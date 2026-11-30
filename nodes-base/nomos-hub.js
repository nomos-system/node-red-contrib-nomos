module.exports = function(RED) {

    const ID = 'nomos-hub';
    const axios = require('axios');
    const ioV2 = require('socket.io-client');
    const ioV4 = require('socket.io-client-v4');

    // How long a command may take until it is answered with an error. The time it
    // waits for the connection and the login counts, so that a command does not run
    // minutes later, when the controller is back.
    const COMMAND_TIMEOUT = 60000;
    // retry of the socket.io version probe while the controller cannot be reached
    const PROBE_RETRY = 5000;
    const RECONNECT_DELAY = 3000;

    //
    // Config/Hub Node
    //
    function nomosConfigNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.host = config.host;
        node.port = config.port;
        const subscriptions = {};
        const subscriptionsByNode = {};
        const eventSubscriptions = {};
        const eventSubscriptionsByNode = {};
        const eventDispatchers = {};
        // commands waiting for a logged-in connection
        const pendingCommands = [];
        // every command not answered yet, waiting or sent
        const activeCommands = new Set();
        node.nodesList = {};
        // the login succeeded on the current connection
        node.authenticated = false;
        // the controller refused the login or the Node-RED module: no reconnect until the next deploy
        node.refused = null;

        // socket.io-client runs its handlers in process.nextTick, where an exception
        // is uncaught and ends Node-RED. Every handler the hub hands to the socket,
        // and every node callback it calls from there, goes through this.
        function guarded(fn) {
            return function() {
                try {
                    return fn.apply(this, arguments);
                }
                catch(e) {
                    node.error('nomos-hub: ' + (e && e.stack ? e.stack : e));
                }
            };
        }

        //
        // Internal Functions
        //
        this.register = function(n) {
            node.nodesList[n.id] = n;
            // a node deployed on its own shows the hub's state too (e.g. the auth error)
            if(node.lastStatus) {
                try {
                    n.status(node.lastStatus);
                } catch(e) {}
            }
        };

        this.deregister = function(n, done) {
            const entries = subscriptionsByNode[n.id];
            if(entries) {
                entries.forEach(function(entry) {
                    const arr = subscriptions[entry.key];
                    if(!arr) return;
                    const idx = arr.indexOf(entry.callback);
                    if(idx !== -1) arr.splice(idx, 1);
                    if(arr.length === 0) delete subscriptions[entry.key];
                });
                delete subscriptionsByNode[n.id];
            }
            const eventEntries = eventSubscriptionsByNode[n.id];
            if(eventEntries) {
                eventEntries.forEach(function(entry) {
                    const arr = eventSubscriptions[entry.eventName];
                    if(!arr) return;
                    const idx = arr.indexOf(entry.handler);
                    if(idx !== -1) arr.splice(idx, 1);
                    if(arr.length === 0) delete eventSubscriptions[entry.eventName];
                });
                delete eventSubscriptionsByNode[n.id];
            }
            delete node.nodesList[n.id];
            return done();
        };

        node.closing = false;
        this.on('close', function(done) {
            node.closing = true;
            pendingCommands.length = 0;
            // the nodes are closing too: nobody is left to answer, and a reply
            // or socket.io's own error on close must not reach them any more
            activeCommands.forEach(function(cmd) {
                cmd.answered = true;
                clearTimeout(cmd.timer);
            });
            activeCommands.clear();
            clearTimeout(node.reconnectTimer);
            clearTimeout(node.probeTimer);
            clearTimeout(node.authRetryTimer);
            node.setStatus('disconnect');
            if(node.socket) {
                node.socket.removeAllListeners();
                try { node.socket.close(); } catch(e) {}
            }
            done();
        });

        // api command execution.
        // The controller registers its API handlers only after the login, and
        // socket.io sends what it buffered while disconnected before the 'connect'
        // listener can send 'auth': such commands would be lost without an answer.
        // So commands wait here until the login succeeded, on the first connection
        // as after a reconnect. Each one gets an answer: the controller's reply or
        // an error {errorCode, errorText} (timeout after COMMAND_TIMEOUT, connection
        // lost after sending, login refused).
        // callback(result, failure): failure is an Error when the hub itself could
        // not get a reply, undefined when the controller answered (even with an error).
        this.emit = function(msg, callback) {
            if(!msg || !msg.payload || !msg.payload.__command) {
                if(callback) callback({errorCode: 'noCommand', errorText: 'no command in payload'});
                return;
            }
            const command = msg.payload.__command;
            delete msg.payload.__command;
            if(node.closing) return;

            const cmd = newCommand(command, msg.payload, callback);
            if(node.refused) {
                cmd.fail(node.refused.code, node.refused.text);
            }
            else if(node.authenticated) {
                sendCommand(cmd);
            }
            else {
                pendingCommands.push(cmd);
            }
        };

        function newCommand(command, payload, callback) {
            const cmd = {
                command: command,
                payload: payload,
                deadline: Date.now() + COMMAND_TIMEOUT,
                answered: false
            };
            cmd.answer = function(result, failure) {
                if(cmd.answered) return;
                cmd.answered = true;
                clearTimeout(cmd.timer);
                activeCommands.delete(cmd);
                const idx = pendingCommands.indexOf(cmd);
                if(idx !== -1) pendingCommands.splice(idx, 1);
                if(callback) guarded(callback)(result, failure);
            };
            cmd.fail = function(code, text) {
                cmd.answer({errorCode: code, errorText: text}, new Error(text));
            };
            cmd.timeout = function() {
                cmd.fail('timeout', 'No reply from the nomos controller to ' + command + ' within ' + (COMMAND_TIMEOUT / 1000) + ' s');
            };
            // Sent, but the connection dropped: the reply will not come. The
            // command is not sent again, the controller may have run it already.
            cmd.disconnected = function() {
                cmd.fail('disconnected', 'The connection to the nomos controller was lost before the reply to ' + command);
            };
            cmd.timer = setTimeout(cmd.timeout, COMMAND_TIMEOUT);
            activeCommands.add(cmd);
            return cmd;
        }

        function sendCommand(cmd) {
            cmd.sent = true;
            if(typeof node.socket.timeout === 'function') {
                // socket.io v4 drops the waiting acknowledgement itself when the time
                // is up or the connection is lost, and says which in the error
                node.socket.timeout(Math.max(1, cmd.deadline - Date.now())).emit(cmd.command, cmd.payload, function(err, result) {
                    if(!err) cmd.answer(result);
                    else if(/timed out/.test(err.message)) cmd.timeout();
                    else cmd.disconnected();
                });
            }
            else {
                node.socket.emit(cmd.command, cmd.payload, function(result) {
                    cmd.answer(result);
                });
            }
        }

        function flushPendingCommands() {
            while(pendingCommands.length && node.authenticated) {
                sendCommand(pendingCommands.shift());
            }
        }

        // subscribe socket.io server events (onSceneTriggered, onEventTriggered, ...).
        // The socket is created asynchronously, so handlers are buffered here and
        // attached once the socket exists; nodes must never touch hub.socket directly.
        function attachEventDispatcher(eventName) {
            if(eventDispatchers[eventName]) return;
            eventDispatchers[eventName] = function(data) {
                const handlers = eventSubscriptions[eventName];
                if(!handlers) return;
                handlers.slice().forEach(function(handler) {
                    guarded(handler)(data);
                });
            };
            node.socket.on(eventName, eventDispatchers[eventName]);
        }

        this.subscribeEvent = function(id, eventName, handler) {
            if(!eventSubscriptions[eventName]) {
                eventSubscriptions[eventName] = [];
            }
            eventSubscriptions[eventName].push(handler);
            if(!eventSubscriptionsByNode[id]) {
                eventSubscriptionsByNode[id] = [];
            }
            eventSubscriptionsByNode[id].push({ eventName: eventName, handler: handler });
            if(node.socket) {
                attachEventDispatcher(eventName);
            }
        };

        // subscribe nodes
        this.subscribe = function(id, cid, property, callback) {
            const key = cid + '_' + property;
            if(!subscriptions[key]) {
                subscriptions[key] = [];
            }
            subscriptions[key].push(callback);
            if(!subscriptionsByNode[id]) {
                subscriptionsByNode[id] = [];
            }
            subscriptionsByNode[id].push({ key: key, callback: callback });
        };

        // emit updates to subscription nodes
        this.subscriptionHandler = function(data) {
            if(!data) return;
            const key = data.cid + '_' + data.property;
            if(subscriptions[key]) {
                subscriptions[key].slice().forEach(function(callback) {
                    guarded(callback)(data);
                });
            }
        };

        // emit updates to subscription nodes
        this.componentUpdateHandler = guarded(function(result) {
            if(!Array.isArray(result)) return;
            result.forEach(node.subscriptionHandler);
        });

        this.setStatus = function(c) {
            let s;
            switch (c) {
                case 'connecting':
                    s = {
                        fill: 'blue',
                        shape: 'ring',
                        text: 'node-red:common.status.connecting'
                    };
                    break;
                case 'reconnecting':
                    s = {
                        fill: 'red',
                        shape: 'ring',
                        text: 'reconnecting'
                    };
                    break;
                case 'connect':
                    s = {
                        fill: 'green',
                        shape: 'dot',
                        text: 'node-red:common.status.connected'
                    };
                    break;
                case 'disconnect':
                    s = {
                        fill: 'red',
                        shape: 'ring',
                        text: 'node-red:common.status.disconnected'
                    };
                    break;
                case 'invalidauth':
                    s = {
                        fill: 'red',
                        shape: 'ring',
                        text: 'authentication error'
                    };
                    break;
                default:
                    s = {
                        fill: 'red',
                        shape: 'ring',
                        text: c
                    };
            }
            node.lastStatus = s;
            Object.keys(node.nodesList).forEach(function(id) {
                try {
                    node.nodesList[id].status(s);
                } catch(e) {}
            });
        };

        //
        // Socket.io Connection Handling
        //
        node.connected = false;
        const baseHost = 'http://' + config.host + ':' + config.port;
        const fullHost = baseHost + '/api/v1';
        node.setStatus('connecting');

        // Detect socket.io version: try v4 path first, fallback to v2
        function createSocket(useV4) {
            if(useV4) {
                node.log('socket.io using v4');
                return ioV4(fullHost, {
                    path: '/socket.io-v4/',
                    query: { knxgroupaddresses: 1 }
                });
            }
            else {
                node.log('socket.io using v2');
                return ioV2(fullHost + '?knxgroupaddresses=1');
            }
        }

        function connectWith(useV4) {
            if(node.closing) return;
            node.socket = createSocket(useV4);
            setupSocketEvents();
        }

        // Only an answer of the controller that it has no such path means an older
        // controller with Socket.IO 2. A timeout or a refused connection (controller
        // restarting, network gone) says nothing about the version: probe again
        // instead of staying on v2 until the next deploy.
        function detectAndConnect() {
            axios.get(baseHost + '/socket.io-v4/?EIO=4&transport=polling', { timeout: 3000 })
                .then(guarded(function() {
                    connectWith(true);
                }), guarded(function(err) {
                    if(node.closing) return;
                    const status = err && err.response && err.response.status;
                    if(status >= 400 && status < 500) {
                        connectWith(false);
                    }
                    else {
                        node.probeTimer = setTimeout(detectAndConnect, PROBE_RETRY);
                    }
                }));
        }

        // The controller refused this hub for good (wrong password, Node-RED not
        // licensed). Logging in again changes nothing and only counts as another
        // failed attempt: stay disconnected and show why until the next deploy.
        function refuse(code, text, status) {
            node.refused = {code: code, text: text};
            node.authenticated = false;
            node.connected = false;
            node.error(text);
            node.setStatus(status);
            clearTimeout(node.reconnectTimer);
            clearTimeout(node.authRetryTimer);
            pendingCommands.slice().forEach(function(cmd) {
                cmd.fail(code, text);
            });
            node.socket.close();
        }

        function setupSocketEvents() {

            // the socket exists now — attach dispatchers for all events
            // that nodes subscribed while it was still being created
            Object.keys(eventSubscriptions).forEach(attachEventDispatcher);

            function socketInitialization() {
                node.socket.emit('init', {uagent: 'node-red-nomos v1', language: 'en'}, guarded(function() {
                    node.socket.emit('getProductProfile', {}, guarded(function(profile) {
                        if(node.closing || node.refused) return;
                        // an error reply (missing permissions, licence) carries no modules
                        if(!profile || !profile.modules || profile.modules.nodered === undefined) {
                            refuse('notEnabled', 'Node-RED is not enabled on this nomos controller', 'not enabled');
                        }
                    }));
                }));
                node.socket.on('onComponentUpdate', node.componentUpdateHandler);
            }

            function socketReconnect() {
                if(node.closing || node.refused) return;
                clearTimeout(node.reconnectTimer);
                node.setStatus('reconnecting');
                node.reconnectTimer = setTimeout(guarded(function() {
                    if(node.closing || node.refused) return;
                    node.socket.connect();
                }), RECONNECT_DELAY);
            }

            function sendAuth() {
                const credentials = node.credentials || {};
                node.socket.emit('auth', {username: credentials.username || '', password: credentials.password || '', persistent: false}, guarded(function(auth) {
                    if(node.closing || node.refused) return;
                    if(auth && auth.errorCode === 109) {
                        // too many attempts: the controller says when it takes the next one
                        const wait = Math.max(Number(auth.retryAfter) || 0, RECONNECT_DELAY / 1000);
                        node.warn('socket.io auth blocked for ' + wait + ' s: ' + (auth.errorText || 'too many attempts'));
                        node.setStatus('invalidauth');
                        clearTimeout(node.authRetryTimer);
                        node.authRetryTimer = setTimeout(guarded(sendAuth), wait * 1000);
                        return;
                    }
                    if(!auth || auth.errorCode) {
                        refuse('invalidAuth', 'socket.io invalid auth' + (auth && auth.errorText ? ': ' + auth.errorText : ''), 'invalidauth');
                        return;
                    }
                    // successful
                    node.log('socket.io connected');
                    node.connected = true;
                    node.authenticated = true;
                    node.setStatus('connect');
                    socketInitialization();
                    flushPendingCommands();
                }));
            }

            node.socket.on('connect', guarded(function() {
                if(node.closing || node.refused) return;
                sendAuth();
            }));

            node.socket.on('disconnect', guarded(function() {
                node.connected = false;
                node.authenticated = false;
                clearTimeout(node.authRetryTimer);
                activeCommands.forEach(function(cmd) {
                    if(cmd.sent) cmd.disconnected();
                });
                node.socket.off('onComponentUpdate', node.componentUpdateHandler);
                if(node.closing || node.refused) return;
                node.warn('socket.io disconnected');
                node.setStatus('disconnect');
                socketReconnect();
            }));

            node.socket.on('error', guarded(function() {
                if(node.closing || node.refused) return;
                node.socket.disconnect();
                socketReconnect();
            }));

            node.socket.on('connect_error', guarded(function() {
                if(node.closing || node.refused) return;
                node.socket.disconnect();
                socketReconnect();
            }));
        }

        detectAndConnect();
    }

    RED.nodes.registerType(ID, nomosConfigNode, {
        credentials: {
            username: {
                type: 'text'
            },
            password: {
                type: 'password'
            }
        }
    });

    // Proxy API endpoints for editor - routes requests through Node-RED server
    // so that authentication works with external controllers.
    // All parameters are sent via POST body to avoid credentials in URLs/logs.
    // Only signed-in editor users who may change flows can use it. The stored
    // credentials of a deployed hub only ever go to that hub's own host and port;
    // for any other target (an undeployed or edited hub) the caller has to send
    // the credentials themselves.
    RED.httpAdmin.post('/nomos-api/:nodeId', RED.auth.needsPermission('flows.write'), function(req, res) {
        const body = req.body || {};
        const apiPath = String(body.path || '');
        if(!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(apiPath)) {
            return res.status(400).json({error: 'Invalid path parameter'});
        }

        const target = proxyTarget(req.params.nodeId, body);
        if(!target) {
            return res.status(400).json({error: 'Missing or invalid host or port parameter'});
        }

        const targetUrl = 'http://' + target.host + ':' + target.port + '/nodered/v1/' + apiPath;

        axios.post(targetUrl, {}, {
            timeout: 10000,
            headers: {
                'auth-username': target.username,
                'auth-password': target.password,
                'auth-persistent': 'false'
            }
        })
        .then(function(response) {
            res.json(response.data);
        })
        .catch(function(err) {
            var status = err.response ? err.response.status : 500;
            res.status(status).json({error: err.message});
        });
    });

    function validHost(host) {
        return /^[A-Za-z0-9.-]+$/.test(host) || /^\[[0-9A-Fa-f:.]+\]$/.test(host);
    }

    function validPort(port) {
        return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
    }

    // Where the proxy sends a request, and with which credentials
    function proxyTarget(nodeId, body) {
        const hub = RED.nodes.getNode(nodeId);
        const stored = hub && hub.type === ID ? RED.nodes.getCredentials(nodeId) : null;
        const host = body.host === undefined ? '' : String(body.host);
        const port = body.port === undefined ? '' : String(body.port);

        // The deployed hub, addressed as deployed: its stored credentials
        const sameTarget = !host || (host === String(hub && hub.host) && port === String(hub && hub.port));
        if(stored && sameTarget) {
            if(!validHost(String(hub.host)) || !validPort(String(hub.port))) return null;
            return {host: String(hub.host), port: String(hub.port), username: stored.username || '', password: stored.password || ''};
        }

        // Anything else: only what the caller sends
        if(!validHost(host) || !validPort(port)) return null;
        return {host: host, port: port, username: String(body.username || ''), password: String(body.password || '')};
    }
};

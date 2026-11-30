module.exports = function(RED) {

    const ID = 'nomos-hub';
    const axios = require('axios');
    const ioV2 = require('socket.io-client');
    const ioV4 = require('socket.io-client-v4');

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
        const pendingCommands = [];
        node.nodesList = {};

        //
        // Internal Functions
        //
        this.register = function(n) {
            node.nodesList[n.id] = n;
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
            clearTimeout(node.reconnectTimer);
            node.setStatus('disconnect');
            if(node.socket) {
                node.socket.removeAllListeners();
                try { node.socket.close(); } catch(e) {}
            }
            done();
        });

        // api command execution.
        // The socket is created only after the async version probe resolves, so a
        // message arriving right after a deploy would hit an undefined socket.
        // Commands are buffered until it exists; from there on socket.io buffers
        // them itself until the connection is up, as it did before the probe.
        this.emit = function(msg, callback) {
            if(!msg.payload || !msg.payload.__command) {
                if(callback) callback({errorCode: 'noCommand', error: 'no command in payload'});
                return;
            }
            const command = msg.payload.__command;
            delete msg.payload.__command;
            if(!node.socket) {
                if(node.closing) return;
                pendingCommands.push({command: command, payload: msg.payload, callback: callback});
                return;
            }
            node.socket.emit(command, msg.payload, callback);
        };

        function flushPendingCommands() {
            while(pendingCommands.length) {
                const pending = pendingCommands.shift();
                node.socket.emit(pending.command, pending.payload, pending.callback);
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
                    handler(data);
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
            const key = data.cid + '_' + data.property;
            if(subscriptions[key]) {
                subscriptions[key].forEach(function(callback) {
                    callback(data);
                });
            }
        };

        // emit updates to subscription nodes
        this.componentUpdateHandler = function(result) {
            result.map(node.subscriptionHandler);
        };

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

        function detectAndConnect() {
            axios.get(baseHost + '/socket.io-v4/?EIO=4&transport=polling', { timeout: 3000 })
                .then(function() {
                    if(node.closing) return;
                    node.socket = createSocket(true);
                    setupSocketEvents();
                })
                .catch(function() {
                    if(node.closing) return;
                    node.socket = createSocket(false);
                    setupSocketEvents();
                });
        }

        function setupSocketEvents() {

            // the socket exists now — attach dispatchers for all events
            // that nodes subscribed while it was still being created, and hand
            // over the commands that arrived in the same window
            Object.keys(eventSubscriptions).forEach(attachEventDispatcher);
            flushPendingCommands();

            function socketInitialization() {
                node.socket.emit('init', {uagent: 'node-red-nomos v1', language: 'en'}, function() {
                    node.socket.emit('getProductProfile', {}, function(profile) {
                        // an error reply (missing permissions, licence) carries no modules
                        if(!profile || !profile.modules || profile.modules.nodered === undefined) {
                            node.setStatus('not enabled');
                            setTimeout(function() {
                                node.socket.close();
                            }, 1000);
                        }
                    });
                });
                node.socket.on('onComponentUpdate', node.componentUpdateHandler);
            }

            function socketReconnect() {
                if(node.closing) return;
                clearTimeout(node.reconnectTimer);
                node.setStatus('reconnecting');
                node.reconnectTimer = setTimeout(function() {
                    if(node.closing) return;
                    node.socket.connect();
                }, 3000);
            }

            node.socket.on('connect', function() {
                node.socket.emit('auth', {username: node.credentials.username || '', password: node.credentials.password || '', persistent: false}, function(auth) {
                    if(!auth || auth.errorCode) {
                        // not successful
                        node.error('socket.io invalid auth');
                        node.setStatus('invalidauth');
                        setTimeout(function() {
                            node.socket.close();
                        }, 3000);
                    }
                    else {
                        // successful
                        node.log('socket.io connected');
                        node.connected = true;
                        node.setStatus('connect');
                        socketInitialization();
                    }
                });
            });

            node.socket.on('disconnect', function() {
                if(node.closing) return;
                node.warn('socket.io disconnected');
                node.connected = false;
                node.setStatus('disconnect');
                node.socket.off('onComponentUpdate', node.componentUpdateHandler);
                socketReconnect();
            });

            node.socket.on('error', function() {
                if(node.closing) return;
                node.socket.disconnect();
                socketReconnect();
            });

            node.socket.on('connect_error', function() {
                if(node.closing) return;
                node.socket.disconnect();
                socketReconnect();
            });
        }

        detectAndConnect();
    }

    RED.nodes.registerType(ID, nomosConfigNode, {
        host: {
            type: 'host'
        },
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

const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// The hub against a controller that is slow, restarting or refusing: the login
// before any command, timeouts, no reconnect loop after a refused login, a
// version probe that retries, exceptions in callbacks, and nodes that pass the
// incoming msg on and call done().
let probes;         // one entry per version probe: {resolve, reject}
let sockets;        // every socket the hub created
let opts;           // how the fake controller answers
let hubs;           // closed after each test, so that no timer keeps running

function makeFakeSocket(version) {
    const listeners = {};
    const s = {
        version: version,
        emits: [],
        acks: [],
        connectCalls: 0,
        closed: false,
        on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
        off(name, fn) {
            if(!listeners[name]) return;
            const idx = listeners[name].indexOf(fn);
            if(idx !== -1) listeners[name].splice(idx, 1);
        },
        removeAllListeners() { Object.keys(listeners).forEach(k => delete listeners[k]); },
        emit(name, data, cb) {
            s.emits.push({ name: name, data: data });
            if(name === 'auth') {
                if(opts.deferAuth) { s.authCb = cb; return; }
                return cb && cb(opts.authReply);
            }
            if(name === 'init') return cb && cb({});
            if(name === 'getProductProfile') return cb && cb(opts.profileReply);
            if(opts.deferCommands) { s.acks.push({ name: name, cb: cb }); return; }
            if(cb) cb(opts.commandReply);
        },
        close() {
            s.closed = true;
            s.serverEmit('disconnect', 'io client disconnect');
        },
        connect() { s.connectCalls++; },
        disconnect() {},
        serverEmit(name, data) { (listeners[name] || []).slice().forEach(fn => fn(data)); },
        listenerCount(name) { return (listeners[name] || []).length; }
    };
    if(version === 4 && opts.v4Timeout) {
        // socket.io v4: socket.timeout(ms).emit(name, data, (err, reply) => {})
        s.timeouts = [];
        s.timeout = function(ms) {
            s.timeouts.push(ms);
            return {
                emit(name, data, cb) {
                    s.emits.push({ name: name, data: data });
                    s.acks.push({ name: name, cb: cb });
                }
            };
        };
    }
    sockets.push(s);
    return s;
}

const origLoad = Module._load;
Module._load = function(req, parent, ...rest) {
    if(req === 'axios') {
        return { get: () => new Promise((resolve, reject) => { probes.push({ resolve: resolve, reject: reject }); }) };
    }
    if(req === 'socket.io-client') return () => makeFakeSocket(2);
    if(req === 'socket.io-client-v4') return () => makeFakeSocket(4);
    return origLoad.call(this, req, parent, ...rest);
};

test.beforeEach(() => {
    probes = [];
    sockets = [];
    hubs = [];
    opts = {
        authReply: { sessionID: 'x' },
        profileReply: { modules: { nodered: {} } },
        commandReply: { ok: true }
    };
});

test.afterEach(async () => {
    for(const hub of hubs) {
        await new Promise(resolve => hub._handlers.close.forEach(fn => fn(resolve)));
    }
});

function nodeStubs(self) {
    self.log = () => {};
    self.warns = [];
    self.warn = (m) => self.warns.push(m);
    self.errors = [];
    self.error = (m) => self.errors.push(m);
    self.statuses = [];
    self.status = (s) => self.statuses.push(s);
    self._handlers = {};
    self.on = function(name, fn) { (self._handlers[name] = self._handlers[name] || []).push(fn); };
    self.sent = [];
    self.send = function(msgs) { self.sent.push(msgs); };
}

function newHub(credentials) {
    delete require.cache[require.resolve('../nodes-base/nomos-hub.js')];
    let ConfigNode;
    require('../nodes-base/nomos-hub.js')({
        nodes: {
            createNode(self) { nodeStubs(self); self.credentials = credentials || { username: 'u', password: 'p' }; },
            registerType(id, fn) { ConfigNode = fn; }
        },
        httpAdmin: { post() {} },
        auth: { needsPermission: () => (req, res, next) => next() }
    });
    const hub = {};
    ConfigNode.call(hub, { host: 'localhost', port: 1234 });
    hubs.push(hub);
    return hub;
}

function newNode(hub, relPath, config) {
    const target = require.resolve('../' + relPath);
    delete require.cache[target];
    let NodeCtor;
    require(target)({
        nodes: {
            createNode(self) { nodeStubs(self); },
            getNode() { return hub; },
            registerType(id, fn) { NodeCtor = fn; }
        }
    });
    const node = { id: config.id || 'n1', _wireCount: 1 };
    NodeCtor.call(node, config);
    return node;
}

// calls a node's input handler the way Node-RED 1.0+ does: (msg, send, done)
function input(node, msg) {
    const call = { sent: [], done: [] };
    node._handlers.input[0](msg, function(msgs) { call.sent.push(msgs); }, function(err) { call.done.push(err); });
    return call;
}

function tick() {
    return new Promise(resolve => setImmediate(resolve));
}

function lastSocket() {
    return sockets[sockets.length - 1];
}

async function connectedHub() {
    const hub = newHub();
    probes[0].resolve();
    await tick();
    lastSocket().serverEmit('connect');
    return hub;
}

const NO_V4 = () => Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } });
const REFUSED = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

//
// 1. component node: no hub.socket in the constructor or on close
//
test('component node constructed before the socket exists does not throw and gets its events', async () => {
    const hub = newHub();                                           // probe pending, no socket yet
    let node;
    assert.doesNotThrow(() => {
        node = newNode(hub, 'nodes-components/nomos-component.js', { config: 'hub1', cid: 'C1', topic: 'comp' });
    });

    probes[0].resolve();
    await tick();
    lastSocket().serverEmit('onComponentUpdate', [{ cid: 'C2', value: 1 }, { cid: 'C1', property: 'state', value: 2 }]);

    assert.strictEqual(node.sent.length, 1);
    assert.strictEqual(node.sent[0][0], null, 'output 1 stays for command replies');
    assert.deepStrictEqual(node.sent[0][1], [{ payload: { cid: 'C1', property: 'state', value: 2 }, topic: 'comp' }]);
});

test('closing a component node before the socket exists runs deregister and stops its events', async () => {
    const hub = newHub();
    const node = newNode(hub, 'nodes-components/nomos-component.js', { config: 'hub1', cid: 'C1' });

    let closed = false;
    assert.doesNotThrow(() => node._handlers.close.forEach(fn => fn(() => { closed = true; })));
    assert.ok(closed, 'done of the close handler must be called');

    probes[0].resolve();
    await tick();
    lastSocket().serverEmit('onComponentUpdate', [{ cid: 'C1', value: 2 }]);
    assert.strictEqual(node.sent.length, 0);
});

//
// 2. commands wait for the login, are sent then, and time out with an error
//
test('commands wait for the login and are sent once it succeeded', async () => {
    opts.deferAuth = true;
    const hub = newHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });

    probes[0].resolve();
    await tick();
    const socket = lastSocket();
    const call = input(node, { payload: {}, topic: 't' });         // socket exists, not connected
    socket.serverEmit('connect');                                   // 'auth' is on its way

    assert.deepStrictEqual(socket.emits.map(e => e.name), ['auth'], 'nothing may go out before the login');
    assert.strictEqual(call.sent.length, 0);

    socket.authCb({ sessionID: 'x' });
    assert.ok(socket.emits.some(e => e.name === 'getRooms'), 'sent after the login');
    assert.strictEqual(call.sent.length, 1);
    assert.deepStrictEqual(call.sent[0][0].payload, { ok: true });
    assert.deepStrictEqual(call.done, [undefined]);
});

test('after a reconnect, commands wait for the new login again', async () => {
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });
    const socket = lastSocket();

    socket.serverEmit('disconnect', 'transport close');
    opts.deferAuth = true;
    input(node, { payload: {} });
    assert.strictEqual(socket.emits.filter(e => e.name === 'getRooms').length, 0, 'not while disconnected');

    socket.serverEmit('connect');
    assert.strictEqual(socket.emits.filter(e => e.name === 'getRooms').length, 0, 'not before the new login');
    socket.authCb({ sessionID: 'y' });
    assert.strictEqual(socket.emits.filter(e => e.name === 'getRooms').length, 1);
});

test('a command without a reply is answered with a timeout error on the error output', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    opts.deferCommands = true;
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });

    const call = input(node, { payload: {}, topic: 't' });
    assert.strictEqual(call.sent.length, 0);

    t.mock.timers.tick(60000);
    assert.strictEqual(call.sent.length, 1);
    assert.strictEqual(call.sent[0][0], null);
    assert.strictEqual(call.sent[0][1].payload.errorCode, 'timeout');
    assert.match(call.sent[0][1].payload.errorText, /getRooms/);
    assert.ok(call.done[0] instanceof Error, 'a timeout is a failure: done(err) for Catch nodes');

    lastSocket().acks[0].cb({ late: true });                        // a late reply changes nothing
    assert.strictEqual(call.sent.length, 1);
});

test('the timeout counts from the input, also while waiting for the connection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const hub = newHub();                                           // never connects
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });

    const call = input(node, { payload: {} });
    t.mock.timers.tick(59999);
    assert.strictEqual(call.sent.length, 0);
    t.mock.timers.tick(1);
    assert.strictEqual(call.sent[0][1].payload.errorCode, 'timeout');

    probes[0].resolve();
    await tick();
    lastSocket().serverEmit('connect');
    assert.strictEqual(lastSocket().emits.filter(e => e.name === 'getRooms').length, 0, 'a timed-out command is not sent later');
});

test('socket.io v4 sends commands with socket.timeout() and reports its timeout', async () => {
    opts.v4Timeout = true;
    const hub = await connectedHub();
    const socket = lastSocket();
    assert.strictEqual(socket.version, 4);

    let answer;
    hub.emit({ payload: { __command: 'getRooms' } }, (result, failure) => { answer = { result, failure }; });
    assert.strictEqual(socket.timeouts.length, 1);
    assert.ok(socket.timeouts[0] > 0 && socket.timeouts[0] <= 60000);

    socket.acks[0].cb(new Error('operation has timed out'));
    assert.strictEqual(answer.result.errorCode, 'timeout');
    assert.ok(answer.failure instanceof Error);
});

test('socket.io v4 hands the reply on without the error argument', async () => {
    opts.v4Timeout = true;
    const hub = await connectedHub();
    let answer;
    hub.emit({ payload: { __command: 'getRooms' } }, (result, failure) => { answer = { result, failure }; });
    lastSocket().acks[0].cb(null, [{ id: 1 }]);
    assert.deepStrictEqual(answer, { result: [{ id: 1 }], failure: undefined });
});

test('a sent command whose connection drops is answered with an error, not sent again', async () => {
    opts.deferCommands = true;
    const hub = await connectedHub();
    const socket = lastSocket();
    let answer;
    hub.emit({ payload: { __command: 'executeScene' } }, (result, failure) => { answer = { result, failure }; });

    socket.serverEmit('disconnect', 'transport close');
    assert.strictEqual(answer.result.errorCode, 'disconnected');
    assert.ok(answer.failure instanceof Error);

    socket.serverEmit('connect');
    assert.strictEqual(socket.emits.filter(e => e.name === 'executeScene').length, 1, 'not repeated after the reconnect');
});

test('socket.io v4 reports a lost connection as such, not as a timeout', async () => {
    opts.v4Timeout = true;
    const hub = await connectedHub();
    let answer;
    hub.emit({ payload: { __command: 'getRooms' } }, (result) => { answer = result; });
    lastSocket().acks[0].cb(new Error('socket has been disconnected'));
    assert.strictEqual(answer.errorCode, 'disconnected');
});

test('closing the hub silences commands still waiting for a reply', async () => {
    opts.v4Timeout = true;
    const hub = await connectedHub();
    let calls = 0;
    hub.emit({ payload: { __command: 'getRooms' } }, () => { calls++; });
    await new Promise(resolve => hub._handlers.close.forEach(fn => fn(resolve)));
    hubs.length = 0;
    lastSocket().acks[0].cb(new Error('socket has been disconnected'));  // what socket.io v4 does on close
    assert.strictEqual(calls, 0);
});

//
// 3. a refused login does not loop; a dropped network does reconnect
//
test('a wrong password does not reconnect, and waiting commands get the error', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    opts.authReply = { errorCode: 110, errorText: 'Authorization failed' };
    const hub = newHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });
    const call = input(node, { payload: {} });

    probes[0].resolve();
    await tick();
    const socket = lastSocket();
    socket.serverEmit('connect');

    assert.ok(socket.closed, 'the socket is closed');
    t.mock.timers.tick(60000);
    assert.strictEqual(socket.connectCalls, 0, 'no reconnect after a refused login');
    assert.strictEqual(socket.emits.filter(e => e.name === 'auth').length, 1, 'one login attempt only');
    assert.strictEqual(node.statuses[node.statuses.length - 1].text, 'authentication error', 'the status keeps the reason');
    assert.ok(hub.errors.some(e => /invalid auth: Authorization failed/.test(e)));

    assert.strictEqual(call.sent[0][1].payload.errorCode, 'invalidAuth');
    assert.ok(call.done[0] instanceof Error);

    const later = input(node, { payload: {} });                     // answered at once, not after 60 s
    assert.strictEqual(later.sent[0][1].payload.errorCode, 'invalidAuth');
});

test('Node-RED not enabled on the controller does not reconnect either', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    opts.profileReply = { errorCode: 403 };
    const hub = await connectedHub();
    const socket = lastSocket();

    assert.ok(socket.closed);
    t.mock.timers.tick(60000);
    assert.strictEqual(socket.connectCalls, 0);
    assert.strictEqual(hub.lastStatus.text, 'not enabled');
});

test('too many login attempts: the login is tried again when the controller allows it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    opts.authReply = { errorCode: 109, errorText: 'Too many authorization attempts', retryAfter: 30 };
    await connectedHub();
    const socket = lastSocket();
    assert.ok(!socket.closed);

    opts.authReply = { sessionID: 'x' };
    t.mock.timers.tick(29999);
    assert.strictEqual(socket.emits.filter(e => e.name === 'auth').length, 1);
    t.mock.timers.tick(1);
    assert.strictEqual(socket.emits.filter(e => e.name === 'auth').length, 2);
    assert.strictEqual(hubs[0].authenticated, true);
});

test('a dropped connection still reconnects', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await connectedHub();
    const socket = lastSocket();

    socket.serverEmit('disconnect', 'transport close');
    t.mock.timers.tick(3000);
    assert.strictEqual(socket.connectCalls, 1);
});

//
// 4. exceptions in socket callbacks are reported, not thrown
//
test('an exception in a reply callback does not throw out of the socket', async () => {
    const hub = await connectedHub();
    assert.doesNotThrow(() => {
        hub.emit({ payload: { __command: 'getRooms' } }, () => { throw new Error('boom'); });
    });
    assert.ok(hub.errors.some(e => /boom/.test(e)));
});

test('an exception in a reply callback of a buffered command does not stop the login', async () => {
    opts.deferAuth = true;
    const hub = newHub();
    probes[0].resolve();
    await tick();
    hub.emit({ payload: { __command: 'getRooms' } }, () => { throw new Error('boom'); });
    hub.emit({ payload: { __command: 'getScenes' } }, () => {});
    lastSocket().serverEmit('connect');

    assert.doesNotThrow(() => lastSocket().authCb({ sessionID: 'x' }));
    assert.ok(lastSocket().emits.some(e => e.name === 'getScenes'), 'the next command still goes out');
});

test('exceptions in event and subscription handlers and odd event data do not throw', async () => {
    const hub = await connectedHub();
    hub.subscribeEvent('n1', 'onSceneTriggered', () => { throw new Error('event boom'); });
    let second = 0;
    hub.subscribeEvent('n2', 'onSceneTriggered', () => { second++; });
    hub.subscribe('n3', 'C1', 'state', () => { throw new Error('subscription boom'); });

    const socket = lastSocket();
    assert.doesNotThrow(() => socket.serverEmit('onSceneTriggered', { id: 1 }));
    assert.strictEqual(second, 1, 'the other handlers still run');
    assert.doesNotThrow(() => socket.serverEmit('onComponentUpdate', [{ cid: 'C1', property: 'state', value: 1 }]));
    assert.doesNotThrow(() => socket.serverEmit('onComponentUpdate', null));
    assert.doesNotThrow(() => socket.serverEmit('onComponentUpdate', [null]));
    assert.ok(hub.errors.some(e => /event boom/.test(e)));
    assert.ok(hub.errors.some(e => /subscription boom/.test(e)));
});

test('nodes filter odd event data without throwing', async () => {
    const hub = await connectedHub();
    const scene = newNode(hub, 'nodes-base/nomos-scene.js', { config: 'hub1', eid: '5', id: 's' });
    const timer = newNode(hub, 'nodes-base/nomos-timer.js', { config: 'hub1', eid: '5', id: 't' });
    const event = newNode(hub, 'nodes-base/nomos-event.js', { config: 'hub1', eid: '5', id: 'e' });
    const component = newNode(hub, 'nodes-components/nomos-component.js', { config: 'hub1', cid: 'C1', id: 'c' });
    const socket = lastSocket();

    ['onSceneTriggered', 'onTimerTriggered', 'onEventTriggered'].forEach(name => socket.serverEmit(name, null));
    socket.serverEmit('onComponentUpdate', { cid: 'C1' });
    assert.deepStrictEqual(hub.errors, []);
    [scene, timer, event, component].forEach(n => assert.strictEqual(n.sent.length, 0));
});

test('two event nodes for the same event both get it', async () => {
    const hub = await connectedHub();
    const a = newNode(hub, 'nodes-base/nomos-event.js', { config: 'hub1', eid: '5', id: 'a' });
    const b = newNode(hub, 'nodes-base/nomos-event.js', { config: 'hub1', eid: '5', id: 'b' });
    lastSocket().serverEmit('onEventTriggered', { eid: '5', state: 1 });
    assert.deepStrictEqual(a.sent[0][1].payload, { state: 1 });
    assert.deepStrictEqual(b.sent[0][1].payload, { state: 1 });
});

//
// 5. the incoming msg goes on, done() is called, the topic belongs to the message
//
test('an api node passes the incoming msg on (msg.res, _msgid) and calls done()', async () => {
    opts.commandReply = [{ id: 1 }];
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });
    const res = { _res: {} };
    const msg = { _msgid: 'abc', payload: {}, topic: 'rooms', req: {}, res: res, extra: 42 };

    const call = input(node, msg);
    assert.strictEqual(call.sent.length, 1);
    const out = call.sent[0][0];
    assert.strictEqual(out, msg, 'the same message object');
    assert.strictEqual(out._msgid, 'abc');
    assert.strictEqual(out.res, res);
    assert.strictEqual(out.extra, 42);
    assert.deepStrictEqual(out.payload, [{ id: 1 }]);
    assert.strictEqual(out.topic, 'rooms');
    assert.strictEqual(call.sent[0][1], null);
    assert.deepStrictEqual(call.done, [undefined]);
});

test('an api error reply goes to the second output and completes without an error', async () => {
    opts.commandReply = { errorCode: 112, errorText: 'Not found' };
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1', topic: 'configured' });
    const msg = { _msgid: 'x', payload: {}, topic: 'in', res: {} };

    const call = input(node, msg);
    assert.strictEqual(call.sent[0][0], null);
    assert.strictEqual(call.sent[0][1], msg);
    assert.deepStrictEqual(msg.payload, { errorCode: 112, errorText: 'Not found' });
    assert.strictEqual(msg.topic, 'configured', 'a configured topic wins, as before');
    assert.deepStrictEqual(call.done, [undefined]);
});

test('overlapping messages each keep their own topic', async () => {
    opts.deferCommands = true;
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1' });

    const first = input(node, { payload: {}, topic: 'first' });
    const second = input(node, { payload: {}, topic: 'second' });
    const acks = lastSocket().acks;
    acks[0].cb({ n: 1 });                                           // the first reply after the second input
    acks[1].cb({ n: 2 });

    assert.strictEqual(first.sent[0][0].topic, 'first');
    assert.strictEqual(second.sent[0][0].topic, 'second');
});

test('a filtered message completes with done()', async () => {
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-api/nomosapi-getrooms.js', { config: 'hub1', topic: 'mine', filter: true });
    const call = input(node, { payload: {}, topic: 'other' });
    assert.strictEqual(call.sent.length, 0);
    assert.deepStrictEqual(call.done, [undefined]);
});

for(const relPath of ['nodes-base/nomos-scene.js', 'nodes-base/nomos-timer.js', 'nodes-base/nomos-event.js']) {
    test(relPath + ' passes the incoming msg on and calls done()', async () => {
        opts.commandReply = undefined;
        const hub = await connectedHub();
        const node = newNode(hub, relPath, { config: 'hub1', eid: '5' });
        const msg = { _msgid: 'm1', payload: 'enable', topic: 't', res: {} };

        const call = input(node, msg);
        assert.strictEqual(call.sent.length, 1);
        assert.strictEqual(call.sent[0][0], msg);
        assert.strictEqual(msg.payload, true, 'same result value as before');
        assert.strictEqual(msg.topic, 't');
        assert.deepStrictEqual(call.done, [undefined]);
    });
}

test('notification profile node passes the incoming msg on and calls done()', async () => {
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-base/nomos-notificationprofile.js', { config: 'hub1', profile: 'p1' });
    const msg = { _msgid: 'm1', payload: { a: 'x' }, res: {} };
    const call = input(node, msg);
    assert.strictEqual(call.sent[0][0], msg);
    assert.strictEqual(msg.payload, false);
    assert.deepStrictEqual(call.done, [undefined]);
    assert.deepStrictEqual(lastSocket().emits.find(e => e.name === 'sendNotification').data, { a: 'x', variables: ['x'], profile: 'p1' });
});

test('component nodes pass the incoming msg on and call done()', async () => {
    opts.commandReply = {};
    const hub = await connectedHub();
    const state = newNode(hub, 'nodes-components/nomos-state.js', { config: 'hub1', cid: 'C1', id: 's' });
    const component = newNode(hub, 'nodes-components/nomos-component.js', { config: 'hub1', cid: 'C1', id: 'c' });

    const msg1 = { _msgid: 'm1', payload: true, res: {} };
    const call1 = input(state, msg1);
    assert.strictEqual(call1.sent[0][0], msg1);
    assert.strictEqual(msg1.payload, true, '!result[cid], as before');
    assert.deepStrictEqual(call1.done, [undefined]);

    const msg2 = { _msgid: 'm2', payload: 'state', res: {} };
    const call2 = input(component, msg2);
    assert.strictEqual(call2.sent[0][0], msg2);
    assert.deepStrictEqual(call2.done, [undefined]);
});

test('an object payload on a raw component node does not become circular', async () => {
    const hub = await connectedHub();
    const raw = newNode(hub, 'nodes-components/nomos-raw.js', { config: 'hub1', cid: 'C1', propertyname: 'state' });
    input(raw, { payload: { on: true } });
    const sent = lastSocket().emits.find(e => e.name === 'componentUpdate').data;
    assert.deepStrictEqual(sent, { on: true, property: 'state', cid: 'C1', value: { on: true } });
});

//
// 6. the version probe
//
test('a failed version probe is retried instead of falling back to v2', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    newHub();
    probes[0].reject(REFUSED());
    await tick();
    assert.strictEqual(sockets.length, 0, 'no socket on a network error');

    t.mock.timers.tick(5000);
    assert.strictEqual(probes.length, 2, 'probed again');
    probes[1].resolve();
    await tick();
    assert.strictEqual(lastSocket().version, 4);
});

test('a timed-out or failing probe (5xx) is retried too', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    newHub();
    probes[0].reject(Object.assign(new Error('timeout of 3000ms exceeded'), { code: 'ECONNABORTED' }));
    await tick();
    t.mock.timers.tick(5000);
    probes[1].reject(Object.assign(new Error('Bad gateway'), { response: { status: 502 } }));
    await tick();
    t.mock.timers.tick(5000);
    assert.strictEqual(probes.length, 3);
    assert.strictEqual(sockets.length, 0);
});

test('a 404 from the controller means Socket.IO 2', async () => {
    newHub();
    probes[0].reject(NO_V4());
    await tick();
    assert.strictEqual(lastSocket().version, 2);
});

test('closing the hub stops the probe retry', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const hub = newHub();
    probes[0].reject(REFUSED());
    await tick();
    await new Promise(resolve => hub._handlers.close.forEach(fn => fn(resolve)));
    hubs.length = 0;
    t.mock.timers.tick(10000);
    assert.strictEqual(probes.length, 1);
});

//
// 7. msg.payload = null
//
test('msg.payload = null does not throw in any node', async () => {
    const hub = await connectedHub();
    const cases = [
        ['nodes-api/nomosapi-getrooms.js', {}],
        ['nodes-base/nomos-scene.js', { eid: '5' }],
        ['nodes-base/nomos-event.js', { eid: '5' }],
        ['nodes-base/nomos-timer.js', { eid: '5' }],
        ['nodes-base/nomos-notificationprofile.js', { profile: 'p' }],
        ['nodes-components/nomos-component.js', { cid: 'C1' }],
        ['nodes-components/nomos-state.js', { cid: 'C1' }]
    ];
    cases.forEach(function([relPath, config], i) {
        const node = newNode(hub, relPath, Object.assign({ config: 'hub1', id: 'null' + i }, config));
        let call;
        assert.doesNotThrow(() => { call = input(node, { payload: null }); }, relPath);
        assert.strictEqual(call.done.length, 1, relPath + ' completes the message');
        assert.strictEqual(call.done[0], undefined, relPath);
    });
    assert.ok(lastSocket().emits.some(e => e.name === 'getRooms'), 'the api node sends with an empty payload');
});

test('msg.payload undefined does not throw in the notification profile node', async () => {
    const hub = await connectedHub();
    const node = newNode(hub, 'nodes-base/nomos-notificationprofile.js', { config: 'hub1', profile: 'p' });
    assert.doesNotThrow(() => input(node, {}));
});

//
// 8. editor label
//
test('the hub label is host:port, or the type name without a host', () => {
    const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'nodes-base', 'nomos-hub.html'), 'utf8');
    const body = html.match(/label: function\(\) \{([\s\S]*?)\n        \}/)[1];
    const label = new Function(body);
    assert.strictEqual(label.call({ host: '10.0.0.2', port: 80 }), '10.0.0.2:80');
    assert.strictEqual(label.call({ host: '', port: 80 }), 'nomos-hub');
});

const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// The editor proxy /nomos-api/:nodeId: who may use it, and where stored credentials go
let posts;
const origLoad = Module._load;
Module._load = function(req, parent, ...rest) {
    if(req === 'axios') {
        return {
            get: () => new Promise(() => {}),
            post: (url, data, options) => {
                posts.push({url, headers: options.headers, timeout: options.timeout});
                return Promise.resolve({data: {ok: true}});
            }
        };
    }
    if(req === 'socket.io-client' || req === 'socket.io-client-v4') {
        return function() {
            return {on() {}, off() {}, emit() {}, close() {}, connect() {}, disconnect() {}};
        };
    }
    return origLoad.call(this, req, parent, ...rest);
};

const HUB = {id: 'hub1', type: 'nomos-hub', host: '127.0.0.1', port: '80'};
const STORED = {username: 'admin', password: 'secret'};

function load(nodes) {
    delete require.cache[require.resolve('../nodes-base/nomos-hub.js')];
    const route = {};
    const RED = {
        nodes: {
            createNode() {},
            registerType() {},
            getNode: id => nodes[id] || null,
            getCredentials: id => (nodes[id] && nodes[id].creds) || null
        },
        auth: {
            needsPermission: permission => {
                route.permission = permission;
                return function guard(req, res, next) { next(); };
            }
        },
        httpAdmin: {
            post(path, ...handlers) {
                route.path = path;
                route.handlers = handlers;
            }
        }
    };
    require('../nodes-base/nomos-hub.js')(RED);
    return route;
}

function call(route, nodeId, body) {
    return new Promise(resolve => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(data) { resolve({status: this.statusCode, data}); }
        };
        route.handlers[route.handlers.length - 1]({params: {nodeId}, body}, res);
    });
}

test.beforeEach(() => { posts = []; });

test('the route requires the flows.write permission', () => {
    const route = load({});
    assert.strictEqual(route.path, '/nomos-api/:nodeId');
    assert.strictEqual(route.permission, 'flows.write');
    assert.strictEqual(route.handlers.length, 2);
});

test('stored credentials go to the deployed hub\'s own host and port', async () => {
    const route = load({hub1: Object.assign({creds: STORED}, HUB)});
    const result = await call(route, 'hub1', {host: '127.0.0.1', port: 80, path: 'scenes'});
    assert.strictEqual(result.status, 200);
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].url, 'http://127.0.0.1:80/nodered/v1/scenes');
    assert.strictEqual(posts[0].headers['auth-username'], 'admin');
    assert.strictEqual(posts[0].headers['auth-password'], 'secret');
    assert.ok(posts[0].timeout > 0);
});

test('stored credentials never go to another host', async () => {
    const route = load({hub1: Object.assign({creds: STORED}, HUB)});
    await call(route, 'hub1', {host: 'evil.example', port: 80, path: 'scenes'});
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].url, 'http://evil.example:80/nodered/v1/scenes');
    assert.strictEqual(posts[0].headers['auth-username'], '');
    assert.strictEqual(posts[0].headers['auth-password'], '');
});

test('credentials of other node types are never used', async () => {
    const route = load({mqtt1: {id: 'mqtt1', type: 'mqtt-broker', host: '127.0.0.1', port: '80', creds: STORED}});
    await call(route, 'mqtt1', {host: '127.0.0.1', port: 80, path: 'scenes'});
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].headers['auth-username'], '');
    assert.strictEqual(posts[0].headers['auth-password'], '');
});

test('an undeployed hub uses the credentials from the request', async () => {
    const route = load({});
    await call(route, 'new1', {host: '192.168.0.9', port: '80', username: 'u', password: 'p', path: 'components/level'});
    assert.strictEqual(posts[0].url, 'http://192.168.0.9:80/nodered/v1/components/level');
    assert.strictEqual(posts[0].headers['auth-username'], 'u');
    assert.strictEqual(posts[0].headers['auth-password'], 'p');
});

for(const [name, body] of [
    ['a path that climbs up', {host: '127.0.0.1', port: 80, path: '../../api/v1/getUsers'}],
    ['a path with a query', {host: '127.0.0.1', port: 80, path: 'scenes?x=1'}],
    ['a host with a path', {host: 'evil.example/x', port: 80, path: 'scenes'}],
    ['a host with credentials', {host: 'user@evil.example', port: 80, path: 'scenes'}],
    ['a port that is no number', {host: '127.0.0.1', port: '80/x', path: 'scenes'}],
    ['a missing host', {port: 80, path: 'scenes'}]
]) {
    test('refuses ' + name, async () => {
        const route = load({});
        const result = await call(route, 'new1', body);
        assert.strictEqual(result.status, 400);
        assert.strictEqual(posts.length, 0);
    });
}

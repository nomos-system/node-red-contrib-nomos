const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// Node-RED's Node.error/warn need `this`: unbound, Node-RED replaces the message with
// "Unexpected Node Error / Node object is not a node-red Node"
function loadNode(file) {
    let Ctor;
    const RED = {
        nodes: {
            createNode(self) {
                self.logged = [];
                self.error = function(msg) {
                    if(this !== self) throw new Error('Node object is not a node-red Node');
                    self.logged.push(['error', msg]);
                };
                self.warn = function(msg) {
                    if(this !== self) throw new Error('Node object is not a node-red Node');
                    self.logged.push(['warn', msg]);
                };
                self.on = () => {};
            },
            getNode: () => null,     // no nomos Controller configured
            registerType(name, fn) { Ctor = fn; }
        }
    };
    require(path.join(__dirname, '..', file))(RED);
    return Ctor;
}

for(const file of [
    'nodes-api/nomosapi-sendnotification.js',
    'nodes-api/nomosapi-oncomponentchange.js',
    'nodes-base/nomos-scene.js',
    'nodes-components/nomos-component.js'
]) {
    test(file + ' reports a missing Controller with its own message', () => {
        const Ctor = loadNode(file);
        const node = {};
        assert.doesNotThrow(() => Ctor.call(node, {config: ''}));
        assert.strictEqual(node.logged.length, 1);
        assert.strictEqual(node.logged[0][0], 'error');
        assert.match(node.logged[0][1], /No nomos Controller Configuration/);
    });
}

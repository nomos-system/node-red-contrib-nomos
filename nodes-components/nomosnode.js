function nomosNode(filename, RED) {
    const ID = require('path').basename(filename, '.js');

    const base = this;
    base.propertyName = '';
    base.mappingName = '';
    base.hasInput = true;

    function nomosObject(config) {
        // Init
        RED.nodes.createNode(this, config);
        const node = this;
        this.nomosHub = RED.nodes.getNode(config.config);
        base.onNodeInit(node, config);
        node.propertyName = base.propertyName;      // important to assign it to inner object (for "raw" nodes working properly)
        node.mappingName = base.mappingName;

        //
        // Actions to Controller
        //
        if(this.nomosHub) {
            this.nomosHub.register(node);

            this.on('close', function(done) {
                node.nomosHub.deregister(node, done);
            });

            if(base.hasInput) {
                node.on('input', function(msg, send, done) {
                    // Node-RED before 1.0 hands over the message only
                    send = send || function() { node.send.apply(node, arguments); };
                    done = done || function(err) { if(err) node.error(err, msg); };

                    // set topic and/or filter for topic
                    const topic = config.topic ? config.topic : config.name;
                    if(config.filter === true && msg.topic !== topic) {
                        log(ID, node.warn.bind(node), 'msg.topic doesn\'t match configured value and filter is enabled. Dropping message.');
                        done();
                        return;
                    }
                    // the reply carries the input topic, unless one is configured
                    const replyTopic = config.topic ? config.topic : (msg.topic ? msg.topic : '');
                    // events take the topic of the last input, as they always did
                    node.topic_in = msg.topic ? msg.topic : '';

                    // a copy: the value below may be msg.payload itself, which must
                    // not end up inside the command (a circular object)
                    let newPayload = {};
                    if(msg.payload !== null && typeof msg.payload === 'object') {
                        newPayload = Object.assign({}, msg.payload);
                    }

                    const cid = config.cid;
                    newPayload.__command = 'componentUpdate';
                    newPayload.property = node.propertyName;
                    newPayload.cid = cid;
                    newPayload.value = base.actionParser(msg);

                    if(!newPayload.property || newPayload.property === '-none-') {
                        log(ID, node.warn.bind(node), 'No property set. Dropping message.');
                        done();
                        return;
                    }
                    if(!newPayload.cid) {
                        log(ID, node.warn.bind(node), 'No component set. Dropping message.');
                        done();
                        return;
                    }

                    msg.payload = newPayload;
                    node.nomosHub.emit(msg, function(result, failure) {
                        // the incoming message goes on, with everything else it carries (msg.res, ...)
                        msg.payload = !(result && result[cid]);
                        msg.topic = replyTopic;
                        send([msg]);
                        done(failure);
                    });
                });
            }
        }
        else {
            log(ID, node.error.bind(node), 'No nomos Controller Configuration');
        }

        //
        // Events from Controller
        //
        if(node._wireCount) {
            if(this.nomosHub) {
                node.nomosHub.subscribe(node.id, config.cid, node.mappingName, function(result) {
                    const topic = config.topic ? config.topic : node.topic_in;

                    if(base.hasInput) {
                        node.send([null, {payload: result, topic: topic}, {payload: result.value, topic: topic}]);
                    }
                    else {
                        node.send([{payload: result, topic: topic}, {payload: result.value, topic: topic}]);
                    }
                });
            }
        }

        //
        // 'Reachable' event from Controller
        //
        if(this.nomosHub) {
            node.nomosHub.subscribe(node.id, config.cid, 'reachable', function(result) {
                var status = {
                    fill: 'green',
                    shape: 'dot',
                    text: 'node-red:common.status.connected'
                };
                if(!result.value) {
                    status = {
                        fill: 'yellow',
                        shape: 'ring',
                        text: 'unreachable'
                    };
                }
                node.status(status);
            });
        }
    }

    RED.nodes.registerType(ID, nomosObject);
}

nomosNode.prototype.actionParser = function(msg) {
    return msg.payload;
};

nomosNode.prototype.onNodeInit = function() {
};

nomosNode.prototype.setHasInput = function(hasInput) {
    this.hasInput = hasInput;
};

nomosNode.prototype.setPropertyNames = function(propertyName, mappingName) {
    this.propertyName = propertyName;
    this.mappingName = mappingName;
    if(!this.mappingName) this.mappingName = this.propertyName;
};

function log(id, logger, message) {
    if(typeof message === 'object') message = JSON.stringify(message);
    logger(id + ': ' + message);
}

module.exports = nomosNode;

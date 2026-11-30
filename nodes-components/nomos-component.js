const ID = require('path').basename(__filename, '.js');

module.exports = function(RED) {

    function nomosObject(config) {
        // Init
        RED.nodes.createNode(this, config);
        const node = this;
        this.nomosHub = RED.nodes.getNode(config.config);

        //
        // Actions to Controller
        //
        if(this.nomosHub) {
            this.nomosHub.register(node);

            this.on('close', function(done) {
                node.nomosHub.deregister(node, done);
            });

            node.on('input', function(msg, send, done) {
                // Node-RED before 1.0 hands over the message only
                send = send || function() { node.send.apply(node, arguments); };
                done = done || function(err) { if(err) node.error(err, msg); };

                // set topic and/or filter for topic
                const topic = config.topic ? config.topic : config.name;
                if(config.filter === true && msg.topic !== topic) {
                    log(node.warn.bind(node), 'msg.topic doesn\'t match configured value and filter is enabled. Dropping message.');
                    done();
                    return;
                }
                // the reply carries the input topic, unless one is configured
                const replyTopic = config.topic ? config.topic : (msg.topic ? msg.topic : '');
                // events take the topic of the last input, as they always did
                node.topic_in = msg.topic ? msg.topic : '';

                let newPayload = msg.payload;
                if(newPayload === null || typeof newPayload !== 'object') {
                    newPayload = {
                        property: msg.payload
                    };
                }

                if(newPayload.property === undefined || newPayload.property === null) {
                    log(node.warn.bind(node), 'No property set. Dropping message.');
                    done();
                    return;
                }

                const cid = config.cid;
                newPayload.cid = cid;
                newPayload.__command = 'componentUpdate';

                msg.payload = newPayload;
                node.nomosHub.emit(msg, function(result, failure) {
                    // the incoming message goes on, with everything else it carries (msg.res, ...)
                    msg.payload = (!result || result.errorCode) ? true : !result[cid];
                    msg.topic = replyTopic;
                    send([msg]);
                    done(failure);
                });
            });
        }
        else {
            log(node.error.bind(node), 'No nomos Controller Configuration');
        }

        //
        // Events from Controller
        //
        this.eventHandler = function(result) {
            if(!Array.isArray(result)) return;
            const topic = config.topic ? config.topic : node.topic_in;
            const messages = result.filter(function(data) {
                return data && data.cid === config.cid;
            }).map(function(data) {
                return {payload: data, topic: topic};
            });
            if(messages.length) {
                node.send([null, messages]);
            }
        };
        // the hub creates its socket only after the version probe: subscribe
        // through the hub, never on hub.socket
        if(node._wireCount) {
            if(this.nomosHub) {
                node.nomosHub.subscribeEvent(node.id, 'onComponentUpdate', node.eventHandler);
            }
        }
    }

    RED.nodes.registerType(ID, nomosObject);
};

function log(logger, message) {
    if(typeof message === 'object') message = JSON.stringify(message);
    logger(ID + ': ' + message);
}

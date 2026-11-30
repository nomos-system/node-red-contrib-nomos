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
                        trigger: msg.payload
                    };
                }

                if(newPayload.trigger === undefined || newPayload.trigger === null) {
                    log(node.warn.bind(node), 'No trigger set. Dropping message.');
                    done();
                    return;
                }

                newPayload.eid = config.eid;
                switch(newPayload.trigger.toString().toLowerCase()) {
                    case '1':
                    case 'true':
                    case 'enable':
                        newPayload.__command = 'enableEvent';
                    break;
                    case '0':
                    case 'false':
                    case 'disable':
                        newPayload.__command = 'disableEvent';
                    break;
                    default:
                        log(node.warn.bind(node), 'Unknown trigger value \'' + newPayload.trigger + '\'. Dropping message.');
                        done();
                        return;
                }
                delete newPayload.trigger;

                msg.payload = newPayload;
                node.nomosHub.emit(msg, function(result, failure) {
                    // the incoming message goes on, with everything else it carries (msg.res, ...)
                    msg.payload = (result && result.errorCode) ? true : !result;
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
            if(!result || result.eid !== config.eid) return;    // filter
            const topic = config.topic ? config.topic : node.topic_in;
            // a copy: every event node gets the same object from the hub
            const payload = Object.assign({}, result);
            delete payload.eid;
            node.send([null, {payload: payload, topic: topic}]);
        };
        if(node._wireCount) {
            if(this.nomosHub) {
                node.nomosHub.subscribeEvent(node.id, 'onEventTriggered', node.eventHandler);
            }
        }
    }

    RED.nodes.registerType(ID, nomosObject);
};

function log(logger, message) {
    if(typeof message === 'object') message = JSON.stringify(message);
    logger(ID + ': ' + message);
}
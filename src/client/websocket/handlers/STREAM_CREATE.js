'use strict';

const streamUpdate = require('./STREAM_UPDATE');

module.exports = (client, packet) => {
  streamUpdate(client, packet);
  client.streams._onCreate(packet.d);
};

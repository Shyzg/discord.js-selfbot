'use strict';

const streamUpdate = require('./STREAM_UPDATE');

module.exports = (client, packet) => {
  if (client.streams._closing.has(packet.d.stream_key)) return;
  try {
    streamUpdate(client, packet);
  } finally {
    client.streams._onCreate(packet.d);
  }
};

'use strict';

const Events = require('../../../util/Events');

// Type 1 is PreloadedUserSettings, the proto READY sends; other types (frecency, ...) are not cached.
module.exports = (client, { d: data }) => {
  if (!client.user || data.settings?.type !== 1) return;
  try {
    client.user.settings._apply(data.settings.proto, data.partial);
  } catch (error) {
    client.emit(Events.Debug, `[USER_SETTINGS_PROTO_UPDATE] failed to decode settings proto: ${error.message}`);
  }
};

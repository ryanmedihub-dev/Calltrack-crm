// Tells open owner pages (ryan-crm) to refresh. The channel is PUBLIC: numbers and source labels
// only, never a name or a phone number. Best-effort, and a no-op without Pusher.
const getPusher = require('./pusher');

function emitOwnerLive(event, payload) {
  try {
    getPusher()?.trigger('owner-live', event, payload).catch(() => {});
  } catch {}
}

module.exports = { emitOwnerLive };

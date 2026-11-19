'use strict';
// Logjika e routing-ut dhe ndërtuesit e ngjarjeve të preference-router (pa I/O, e testueshme).

const CHANNELS = ['email', 'sms', 'push'];
const DEADLINE_MS = 55 * 1000; // asnjë riprovim pas accepted_at + 55 s (AGENTS.md)
const SCHEMA_VERSION = '1';

const REQUIRED_ACCEPTED = ['event_id', 'notification_id', 'recipient_id', 'type', 'payload', 'accepted_at'];

// Konsumuesi pranon vetëm ngjarje që kanë fushat që i duhen (ana e konsumuesit të kontratës)
function parseAccepted(evt) {
  const missing = REQUIRED_ACCEPTED.filter((k) => evt == null || evt[k] === undefined || evt[k] === null);
  if (missing.length) throw new Error(`notifications.accepted missing fields: ${missing.join(', ')}`);
  return { ...evt, priority: evt.priority || 'normal' };
}

// Pa preferenca: high → sms + email, të tjerat → email + push
function defaultChannels(priority) {
  return priority === 'high' ? ['sms', 'email'] : ['email', 'push'];
}

function resolveChannels(prefs, type, priority) {
  if (!prefs || !prefs.channels) return defaultChannels(priority);
  return CHANNELS.filter((ch) => {
    const p = prefs.channels[ch];
    if (!p || p.enabled === false) return false;
    return !Array.isArray(p.types) || p.types.length === 0 || p.types.includes(type);
  });
}

// Një detyrë për kanal. event_id = delivery_id: nëse router-i e përsërit fan-out-in pas rrëzimit,
// detyra e dyfishtë ka të njëjtin çelës dhe libri te channel-workers e ndalon.
function buildDeliveryEvents(accepted, channels) {
  const deadline = new Date(new Date(accepted.accepted_at).getTime() + DEADLINE_MS).toISOString();
  return channels.map((channel) => {
    const delivery_id = `${accepted.notification_id}:${channel}`;
    return {
      stream: `delivery.${channel}`,
      event: {
        event_id: delivery_id,
        notification_id: accepted.notification_id,
        occurred_at: new Date().toISOString(),
        schema_version: SCHEMA_VERSION,
        delivery_id,
        channel,
        attempt: 1,
        deadline_at: deadline,
        recipient_id: accepted.recipient_id,
        type: accepted.type,
        payload: accepted.payload,
      },
    };
  });
}

function buildRoutedAudit(accepted, channels) {
  return {
    event_id: `${accepted.notification_id}:ROUTED`,
    notification_id: accepted.notification_id,
    occurred_at: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    delivery_id: null,
    state: 'ROUTED',
    detail: channels.length ? `channels=${channels.join(',')}` : 'no channels (opt-out)',
  };
}

module.exports = { CHANNELS, parseAccepted, resolveChannels, buildDeliveryEvents, buildRoutedAudit };

'use strict';
// Ndërtuesit e ngjarjeve që publikon intake-api (prodhuesi).
// Forma kontrollohet nga tests/contract kundrejt contracts/events/*.schema.json.

const SCHEMA_VERSION = '1';

// notifications.accepted — event_id = notification_id (një ngjarje e tillë për njoftim)
function buildAcceptedEvent(n) {
  return {
    event_id: n.notification_id,
    notification_id: n.notification_id,
    occurred_at: n.accepted_at,
    schema_version: SCHEMA_VERSION,
    app_id: n.app_id,
    recipient_id: n.recipient_id,
    type: n.type,
    priority: n.priority || 'normal',
    payload: n.payload,
    accepted_at: n.accepted_at,
  };
}

// audit.events me state=ACCEPTED — event_id deterministik, që ripublikimi të jetë i sigurt
function buildAcceptedAudit(n) {
  return {
    event_id: `${n.notification_id}:ACCEPTED`,
    notification_id: n.notification_id,
    occurred_at: n.accepted_at,
    schema_version: SCHEMA_VERSION,
    delivery_id: null,
    state: 'ACCEPTED',
    detail: `app=${n.app_id} type=${n.type}`,
  };
}

module.exports = { buildAcceptedEvent, buildAcceptedAudit, SCHEMA_VERSION };

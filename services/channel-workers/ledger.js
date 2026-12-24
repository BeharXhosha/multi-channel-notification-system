'use strict';
// Funksione pa I/O të channel-workers: forma e përgjigjes së librit (kontrata HTTP) dhe ngjarjet që publikon.

const SCHEMA_VERSION = '1';
const REQUIRED_DELIVERY = ['event_id', 'delivery_id', 'notification_id', 'channel', 'deadline_at', 'recipient_id', 'payload'];

function parseDelivery(evt) {
  const missing = REQUIRED_DELIVERY.filter((k) => evt == null || evt[k] === undefined || evt[k] === null);
  if (missing.length) throw new Error(`delivery event missing fields: ${missing.join(', ')}`);
  return { ...evt, attempt: Number(evt.attempt || 1) };
}

// Rreshti i delivery_ledger → DeliveryEntry (contracts/channel-workers.openapi.yaml)
function toDeliveryEntry(row) {
  return {
    delivery_id: row.delivery_id,
    notification_id: row.notification_id,
    channel: row.channel,
    state: row.state,
    attempt: row.attempt,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function buildAudit(d, state, detail) {
  return {
    event_id: `${d.delivery_id}:${state}:${d.attempt}`,
    notification_id: d.notification_id,
    occurred_at: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    delivery_id: d.delivery_id,
    state,
    detail: detail || null,
  };
}

// delivery.dead mban recipient_id dhe payload që dlq-audit të mund ta riderdhë
function buildDeadEvent(d, reason, lastError) {
  return {
    event_id: `${d.delivery_id}:dead:${d.attempt}`,
    notification_id: d.notification_id,
    occurred_at: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    delivery_id: d.delivery_id,
    channel: d.channel,
    reason,
    last_error: lastError || null,
    attempt: d.attempt,
    recipient_id: d.recipient_id,
    type: d.type || null,
    payload: d.payload,
  };
}

// Riprovimi i planifikuar (F5): e njëjta detyrë delivery.v1, me attempt + 1 dhe retry_of = tentativa që dështoi.
// event_id është deterministik: dy planifikime të së njëjtës tentativë japin të njëjtin event_id.
function buildRetryEvent(d, attempt) {
  return {
    event_id: `${d.delivery_id}:retry:${attempt}`,
    notification_id: d.notification_id,
    occurred_at: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    delivery_id: d.delivery_id,
    channel: d.channel,
    attempt: attempt + 1,
    retry_of: attempt,
    deadline_at: d.deadline_at,
    recipient_id: d.recipient_id,
    ...(d.type ? { type: d.type } : {}),
    payload: d.payload,
    ...(d.redrive ? { redrive: true } : {}),
  };
}

module.exports = { parseDelivery, toDeliveryEntry, buildAudit, buildDeadEvent, buildRetryEvent, SCHEMA_VERSION };

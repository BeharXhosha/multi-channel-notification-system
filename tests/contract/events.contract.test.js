'use strict';
// Contract tests për ngjarjet (Redis Streams).
// Prodhuesi: çdo ngjarje që ndërton kodi duhet të kalojë skemën te contracts/events/.
// Konsumuesi: kodi i konsumuesit duhet të pranojë shembullin e skemës dhe të refuzojë ngjarje pa fushat e detyrueshme.
// Ekzekutimi: npm test   (ose: node --test tests/contract/*.test.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { validate } = require('./validate');

const root = path.join(__dirname, '..', '..');
const schema = (name) => require(path.join(root, 'contracts', 'events', `${name}.schema.json`));
const intake = require(path.join(root, 'services', 'intake-api', 'events'));
const routing = require(path.join(root, 'services', 'preference-router', 'routing'));
const workers = require(path.join(root, 'services', 'channel-workers', 'ledger'));

const notification = {
  notification_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10',
  app_id: 'app-123',
  recipient_id: 'user-456',
  type: 'otp',
  priority: 'high',
  payload: { subject: 'OTP', body: 'Kodi juaj është 123456.' },
  accepted_at: '2026-11-19T10:00:00.000Z',
};

function assertValid(schemaName, value) {
  const errors = validate(schema(schemaName), value);
  assert.deepEqual(errors, [], `${schemaName} contract broken:\n  ${errors.join('\n  ')}`);
}

test('intake-api → notifications.accepted: prodhuesi respekton skemën', () => {
  assertValid('notifications.accepted.v1', intake.buildAcceptedEvent(notification));
});

test('preference-router pranon notifications.accepted sipas skemës (konsumuesi)', () => {
  const example = schema('notifications.accepted.v1').examples[0];
  const parsed = routing.parseAccepted(example);
  assert.equal(parsed.notification_id, example.notification_id);
  const broken = { ...example };
  delete broken.recipient_id;
  assert.throws(() => routing.parseAccepted(broken), /recipient_id/);
});

test('preference-router → delivery.<channel>: një detyrë për kanal, sipas skemës', () => {
  const accepted = intake.buildAcceptedEvent(notification);
  const out = routing.buildDeliveryEvents(accepted, ['sms', 'email']);
  assert.deepEqual(out.map((d) => d.stream), ['delivery.sms', 'delivery.email']);
  for (const d of out) {
    assertValid('delivery.v1', d.event);
    assert.equal(d.event.delivery_id, `${notification.notification_id}:${d.event.channel}`);
    assert.equal(d.event.event_id, d.event.delivery_id, 'event_id must equal delivery_id so a repeated fan-out dedups');
  }
  // afati: accepted_at + 55 s
  assert.equal(out[0].event.deadline_at, '2026-11-19T10:00:55.000Z');
});

test('channel-workers pranon delivery.<channel> sipas skemës (konsumuesi)', () => {
  const example = schema('delivery.v1').examples[0];
  assert.equal(workers.parseDelivery(example).delivery_id, example.delivery_id);
  const broken = { ...example };
  delete broken.deadline_at;
  assert.throws(() => workers.parseDelivery(broken), /deadline_at/);
});

test('channel-workers → delivery.dead: prodhuesi respekton skemën', () => {
  const d = workers.parseDelivery(schema('delivery.v1').examples[0]);
  assertValid('delivery.dead.v1', workers.buildDeadEvent(d, 'provider_down', 'status 503'));
});

test('audit.events nga të tre prodhuesit respektojnë skemën', () => {
  const accepted = intake.buildAcceptedEvent(notification);
  const d = workers.parseDelivery(schema('delivery.v1').examples[0]);
  assertValid('audit.events.v1', intake.buildAcceptedAudit(notification));
  assertValid('audit.events.v1', routing.buildRoutedAudit(accepted, ['sms']));
  assertValid('audit.events.v1', workers.buildAudit(d, 'SENT', 'fake-ref'));
  assertValid('audit.events.v1', workers.buildAudit(d, 'DEAD', 'deadline'));
});

'use strict';
// Rezilienca e channel-workers (F5, ADR-003): backoff me jitter, circuit breaker për ofrues, token bucket.
// Ora dhe rastësia janë të rreme, kështu që testet janë deterministe dhe zgjasin milisekonda.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const { backoffDelay, CircuitBreaker, TokenBucket } = require(path.join(root, 'services', 'channel-workers', 'resilience'));
const { BACKOFF_MS, jittered } = require(path.join(root, 'services', 'dlq-audit', 'ledger-client'));
const { buildRetryEvent, parseDelivery } = require(path.join(root, 'services', 'channel-workers', 'ledger'));
const { validate } = require('./validate');

const loadSchema = (name) => require(path.join(root, 'contracts', 'events', `${name}.schema.json`));

test('backoff: tavani rritet 1, 2, 4, 8, 16 s dhe ndalet te 16 s', () => {
  const max = (n) => backoffDelay(n, { random: () => 1 });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(max), [1000, 2000, 4000, 8000, 16000, 16000, 16000]);
});

test('backoff: full jitter, vonesa është e rastësishme mes minimumit dhe tavanit', () => {
  assert.equal(backoffDelay(3, { random: () => 0 }), 100, 'minimumi 100 ms, jo 0');
  assert.equal(backoffDelay(3, { random: () => 0.5 }), 2000);
  const delays = Array.from({ length: 200 }, () => backoffDelay(4));
  assert.ok(delays.every((d) => d >= 100 && d <= 8000));
  // Pa jitter të gjitha do të ishin 8000; me jitter shpërndahen në gjithë intervalin
  assert.ok(new Set(delays).size > 150, 'vonesat duhet të ndryshojnë nga njëra-tjetra');
  assert.ok(Math.min(...delays) < 2000 && Math.max(...delays) > 6000);
});

test('ledger-client: riprovimet e dlq-audit kanë backoff eksponencial me jitter', () => {
  assert.deepEqual(BACKOFF_MS, [100, 200]);
  assert.equal(jittered(200, () => 0), 0);
  assert.equal(jittered(200, () => 1), 200);
});

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
}

test('breaker: hapet pas 5 dështimesh radhazi dhe pastaj nuk lejon thirrje (fail-fast)', () => {
  const c = clock();
  const changes = [];
  const b = new CircuitBreaker({ name: 'sms', now: c.now, onStateChange: (e) => changes.push(e) });
  for (let i = 0; i < 4; i++) { assert.ok(b.allow()); b.record(false); }
  assert.equal(b.state, 'CLOSED');
  b.allow(); b.record(false);
  assert.equal(b.state, 'OPEN');
  assert.equal(b.allow(), false);
  assert.equal(b.retryAt(), c.t + 15000);
  assert.deepEqual(changes.map((e) => `${e.from}>${e.to}:${e.reason}`), ['CLOSED>OPEN:5_consecutive_failures']);
});

test('breaker: një sukses e rinis numërimin radhazi', () => {
  const b = new CircuitBreaker({ name: 'sms', now: clock().now });
  for (let i = 0; i < 4; i++) b.record(false);
  b.record(true);
  for (let i = 0; i < 4; i++) b.record(false);
  assert.equal(b.state, 'CLOSED');
});

test('breaker: hapet edhe me ≥ 50 % dështime në 10 s (min. 20 thirrje)', () => {
  const c = clock();
  const b = new CircuitBreaker({ name: 'email', now: c.now });
  // 10 sukses + 10 dështime të ndërthurura: asnjëherë 5 radhazi, por 50 % e 20 thirrjeve
  for (let i = 0; i < 20; i++) { b.record(i % 2 === 0); c.advance(100); }
  assert.equal(b.state, 'OPEN');
});

test('breaker: dështimet më të vjetra se 10 s nuk numërohen', () => {
  const c = clock();
  const b = new CircuitBreaker({ name: 'email', now: c.now });
  for (let i = 0; i < 19; i++) { b.record(i % 2 === 0); c.advance(100); }
  c.advance(11000);
  b.record(false);
  assert.equal(b.state, 'CLOSED');
});

test('breaker: pas 15 s gjysmë-hapet, lejon 3 sonda dhe mbyllet pas 3 sukseseve', () => {
  const c = clock();
  const b = new CircuitBreaker({ name: 'sms', now: c.now });
  for (let i = 0; i < 5; i++) b.record(false);
  c.advance(14999);
  assert.equal(b.allow(), false);
  c.advance(1);
  assert.equal(b.allow(), true);
  assert.equal(b.state, 'HALF_OPEN');
  assert.equal(b.allow(), true);
  assert.equal(b.allow(), true);
  assert.equal(b.allow(), false, 'vetëm 3 sonda njëkohësisht');
  b.record(true); b.record(true);
  assert.equal(b.state, 'HALF_OPEN');
  b.record(true);
  assert.equal(b.state, 'CLOSED');
  assert.equal(b.allow(), true);
});

test('breaker: një sondë e dështuar e hap sërish për 15 s', () => {
  const c = clock();
  const b = new CircuitBreaker({ name: 'sms', now: c.now });
  for (let i = 0; i < 5; i++) b.record(false);
  c.advance(15000);
  assert.ok(b.allow());
  b.record(false);
  assert.equal(b.state, 'OPEN');
  assert.equal(b.retryAt(), c.t + 15000);
});

test('breaker: record(null) liron vendin e sondës pa e numëruar si sukses ose dështim', () => {
  const c = clock();
  const b = new CircuitBreaker({ name: 'push', now: c.now, halfOpenProbes: 1 });
  for (let i = 0; i < 5; i++) b.record(false);
  c.advance(15000);
  assert.ok(b.allow());
  assert.equal(b.allow(), false);
  b.record(null);
  assert.equal(b.state, 'HALF_OPEN');
  assert.ok(b.allow(), 'vendi i sondës u lirua');
});

test('breaker: një për ofrues — SMS i hapur nuk prek email-in', () => {
  const c = clock();
  const sms = new CircuitBreaker({ name: 'sms', now: c.now });
  const email = new CircuitBreaker({ name: 'email', now: c.now });
  for (let i = 0; i < 5; i++) sms.record(false);
  assert.equal(sms.allow(), false);
  assert.equal(email.allow(), true);
  assert.equal(sms.status().state, 'OPEN');
  assert.ok(sms.status().opens_at);
  assert.equal(email.status().state, 'CLOSED');
});

test('token bucket: kufiri për ofrues, teprica pret (nuk hidhet)', () => {
  const c = clock();
  const tb = new TokenBucket({ ratePerS: 10, burst: 2, now: c.now });
  assert.equal(tb.take(), 0);
  assert.equal(tb.take(), 0);
  assert.equal(tb.take(), 100, 'e treta pret 100 ms (10/s)');
  assert.equal(tb.take(), 200);
  tb.refund();
  c.advance(1000);
  assert.equal(tb.take(), 0);
});

test('riprovimi i planifikuar është një delivery.v1 i vlefshëm me attempt + 1 dhe retry_of', () => {
  const d = parseDelivery({
    event_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10:sms', notification_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10',
    occurred_at: '2026-12-24T10:00:00.000Z', schema_version: '1', delivery_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10:sms',
    channel: 'sms', attempt: 2, deadline_at: '2026-12-24T10:00:55.000Z', recipient_id: 'user-456', type: 'otp',
    payload: { body: 'Kodi 123456' },
  });
  const r = buildRetryEvent(d, 2);
  assert.equal(r.attempt, 3);
  assert.equal(r.retry_of, 2);
  assert.equal(r.event_id, `${d.delivery_id}:retry:2`);
  assert.equal(r.deadline_at, d.deadline_at, 'afati nuk zgjatet nga riprovimi');
  assert.deepEqual(validate(loadSchema('delivery.v1'), r), []);
});

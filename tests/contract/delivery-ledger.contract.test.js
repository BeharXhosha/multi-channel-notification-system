'use strict';
// Contract test për thirrjen sinkrone dlq-audit → channel-workers: GET /v1/delivery-ledger/{delivery_id}
// Burimi i së vërtetës: contracts/channel-workers.openapi.yaml · components.schemas.DeliveryEntry
// - Ofruesi (channel-workers.toDeliveryEntry) duhet të kthejë fushat e detyrueshme dhe vlera të lejuara.
// - Konsumuesi (dlq-audit.parseDeliveryEntry) duhet të pranojë atë që kthen ofruesi.
// - Klienti duhet të respektojë timeout-in prej 500 ms.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const { toDeliveryEntry } = require(path.join(root, 'services', 'channel-workers', 'ledger'));
const { parseDeliveryEntry, fetchLedger, LedgerUnavailable, TIMEOUT_MS } = require(path.join(root, 'services', 'dlq-audit', 'ledger-client'));

// Lexon nga OpenAPI vetëm atë që na duhet: required dhe enum-et e DeliveryEntry (pa parser YAML, ADR-007)
function deliveryEntryContract() {
  // Git në Windows mund ta nxjerrë YAML-in me CRLF: normalizohet në LF para kërkimit
  const yaml = fs.readFileSync(path.join(root, 'contracts', 'channel-workers.openapi.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const block = yaml.split(/\n {4}DeliveryEntry:\n/)[1].split(/\n {4}\S/)[0];
  const required = block.match(/required: \[([^\]]+)\]/)[1].split(',').map((s) => s.trim());
  const enumOf = (field) => {
    const m = block.match(new RegExp(`\\n {8}${field}:[\\s\\S]*?enum: \\[([^\\]]+)\\]`));
    return m[1].split(',').map((s) => s.trim());
  };
  return { required, channel: enumOf('channel'), state: enumOf('state') };
}

const row = {
  delivery_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10:sms',
  notification_id: '6f1c2a9e-3b7d-4d2a-9a51-0d3e2b8c4f10',
  channel: 'sms',
  state: 'FAILED',
  attempt: 3,
  provider_ref: null,
  last_error: 'provider_down: status 503',
  created_at: new Date('2026-11-19T10:00:00Z'),
  updated_at: new Date('2026-11-19T10:00:50Z'),
};

test('OpenAPI DeliveryEntry lexohet (kontrata ekziston)', () => {
  const c = deliveryEntryContract();
  assert.deepEqual(c.required, ['delivery_id', 'notification_id', 'channel', 'state']);
});

test('channel-workers (ofruesi) kthen DeliveryEntry sipas OpenAPI', () => {
  const c = deliveryEntryContract();
  const entry = toDeliveryEntry(row);
  for (const k of c.required) assert.ok(entry[k] !== undefined && entry[k] !== null, `missing required field ${k}`);
  assert.ok(c.channel.includes(entry.channel), `channel ${entry.channel} not in contract`);
  assert.ok(c.state.includes(entry.state), `state ${entry.state} not in contract`);
  assert.ok(!('last_error' in entry) && !('provider_ref' in entry), 'internal columns must not leak into the contract');
});

test('dlq-audit (konsumuesi) pranon atë që kthen channel-workers', () => {
  const parsed = parseDeliveryEntry(JSON.parse(JSON.stringify(toDeliveryEntry(row))));
  assert.equal(parsed.state, 'FAILED');
  assert.throws(() => parseDeliveryEntry({ ...toDeliveryEntry(row), state: 'DONE' }), /unknown state/);
});

test('çdo state i kontratës njihet nga konsumuesi', () => {
  for (const state of deliveryEntryContract().state) {
    assert.equal(parseDeliveryEntry({ ...toDeliveryEntry(row), state }).state, state);
  }
});

test('klienti ndalet pas timeout-it 500 ms dhe 2 riprovimeve', async () => {
  let calls = 0;
  // AbortSignal.timeout() përdor një timer unref: pa këtë timer "keepAlive", Node mbaron event loop-in
  // para se të skadojë timeout-i dhe testi anulohet (cancelledByParent).
  const hang = (url, { signal }) => new Promise((_, reject) => {
    calls++;
    const keepAlive = setTimeout(() => {}, 10 * TIMEOUT_MS);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); });
  });
  const t0 = Date.now();
  await assert.rejects(fetchLedger('http://cw', row.delivery_id, { fetchImpl: hang }), LedgerUnavailable);
  const ms = Date.now() - t0;
  assert.equal(calls, 3);
  assert.ok(ms >= 3 * TIMEOUT_MS && ms < 3 * TIMEOUT_MS + 1000, `took ${ms} ms`);
});

test('klienti kthen null për 404 (dërgim i panjohur)', async () => {
  const notFound = async () => ({ status: 404, ok: false });
  assert.equal(await fetchLedger('http://cw', 'x:sms', { fetchImpl: notFound }), null);
});

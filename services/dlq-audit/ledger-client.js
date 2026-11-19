'use strict';
// Klienti i thirrjes sinkrone dlq-audit → channel-workers: GET /v1/delivery-ledger/{delivery_id}
// Timeout 500 ms, 2 riprovime (100 ms, 200 ms). GET është idempotent, kështu që riprovimi është i sigurt.
// parseDeliveryEntry është ana e konsumuesit të kontratës: çka pret dlq-audit nga përgjigjja.

const TIMEOUT_MS = 500;
const BACKOFF_MS = [100, 200];
const STATES = ['SENDING', 'SENT', 'FAILED'];
const CHANNELS = ['email', 'sms', 'push'];

function parseDeliveryEntry(body) {
  if (!body || typeof body !== 'object') throw new Error('DeliveryEntry: body is not an object');
  for (const k of ['delivery_id', 'notification_id', 'channel', 'state']) {
    if (typeof body[k] !== 'string') throw new Error(`DeliveryEntry: missing or invalid ${k}`);
  }
  if (!STATES.includes(body.state)) throw new Error(`DeliveryEntry: unknown state ${body.state}`);
  if (!CHANNELS.includes(body.channel)) throw new Error(`DeliveryEntry: unknown channel ${body.channel}`);
  return { delivery_id: body.delivery_id, state: body.state, channel: body.channel, attempt: body.attempt };
}

class LedgerUnavailable extends Error {}

// Kthen DeliveryEntry, null për 404, ose hedh LedgerUnavailable pas riprovimeve
async function fetchLedger(baseUrl, deliveryId, { fetchImpl = fetch, log = () => {} } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt - 1]));
    const t0 = Date.now();
    try {
      const res = await fetchImpl(`${baseUrl}/v1/delivery-ledger/${encodeURIComponent(deliveryId)}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 404) return null;
      if (res.status >= 500) throw new Error(`status ${res.status}`);
      if (!res.ok) throw new LedgerUnavailable(`unexpected status ${res.status}`);
      return parseDeliveryEntry(await res.json());
    } catch (err) {
      if (err instanceof LedgerUnavailable) throw err;
      lastErr = err.name === 'TimeoutError' ? new Error(`timeout after ${TIMEOUT_MS} ms`) : err;
      log('ledger_call_failed', { delivery_id: deliveryId, attempt: attempt + 1, ms: Date.now() - t0, error: lastErr.message });
    }
  }
  throw new LedgerUnavailable(lastErr ? lastErr.message : 'unavailable');
}

module.exports = { fetchLedger, parseDeliveryEntry, LedgerUnavailable, TIMEOUT_MS, BACKOFF_MS };

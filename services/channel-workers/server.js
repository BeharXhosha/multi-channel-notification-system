'use strict';
// channel-workers — punëtorët email/SMS/push
// Konsumues idempotent: çdo detyrë kalon nga delivery_ledger (çelës unik delivery_id) PARA thirrjes te ofruesi (ADR-002).
// Dështim i përkohshëm → pa XACK, riprovohet pas 5 s (XAUTOCLAIM) vetëm nëse afati lejon; përndryshe delivery.dead.
// Breaker dhe rate limit për ofrues (ADR-003) vijnë në F5.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const Redis = require('ioredis');
const { startConsumer } = require('./consumer');
const { createLifecycle } = require('./lifecycle');
const { parseDelivery, toDeliveryEntry, buildAudit, buildDeadEvent } = require('./ledger');

const SERVICE = 'channel-workers';
// Versioni vjen nga imazhi (Dockerfile: ARG APP_VERSION), që rolling update i një imazhi të ri të duket te /health
const VERSION = process.env.APP_VERSION || '0.3.0';
const PORT = Number(process.env.PORT || 8083);
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://workers:workers_dev@localhost:5432/workers';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const PROVIDER_URL = process.env.PROVIDER_URL || 'http://localhost:8090';
// 3 s për ofruesin e rremë; ofruesit e vërtetë (SMTP, Twilio) marrin më shumë kohë: PROVIDER_TIMEOUT_MS=10000
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 3000);
const RETRY_AFTER_MS = 5000;       // XAUTOCLAIM min-idle = vonesa para riprovimit
const STALE_SENDING_MS = 4000;     // rresht SENDING më i vjetër se kaq = punëtori ka vdekur ose dështoi
// Vetëm për matje në ditar ("para idempotencës"). Kurrë në prodhim.
const DEDUP = process.env.LEDGER_DEDUP !== 'off';
const STREAM_MAXLEN = '100000';
const GROUP = 'channel-workers';
const CHANNELS = ['email', 'sms', 'push'];
const startedAt = Date.now();

const stats = { sent: 0, duplicate_suppressed: 0, provider_errors: 0, dead: 0, recovered_from_provider: 0, db_ready: false };
const providers = Object.fromEntries(CHANNELS.map((c) => [c, { failure_count: 0, last_failure_at: null }]));

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...fields }));
}

// connectionTimeoutMillis: pa të, një kërkesë pret pafundësisht kur Postgres nuk arrihet
const pool = new Pool({ connectionString: DATABASE_URL, max: 10, connectionTimeoutMillis: 3000 });
pool.on('error', (err) => log('db_pool_error', { error: err.message }));
// Edhe lidhja që është "e marrë hua" (pool.connect, në mes të një transaksioni) lëshon 'error' kur Postgres ndalet.
// Pa këtë dëgjues Node e rrëzon procesin ("Unhandled 'error' event"); me të, kërkesa dështon dhe procesi vazhdon.
pool.on('connect', (client) => client.on('error', (err) => log('db_client_error', { error: err.message })));
const redis = new Redis(REDIS_URL, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
redis.on('error', (err) => log('redis_error', { error: err.message }));

function send(res, status, body, type = 'application/json') {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function problem(res, status, title, detail) {
  send(res, status, { type: 'about:blank', title, status, detail }, 'application/problem+json');
}

function xaddArgs(stream, evt) {
  return [stream, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', evt.event_id, 'data', JSON.stringify(evt)];
}

async function publish(...pairs) {
  const tx = redis.multi();
  for (const [stream, evt] of pairs) tx.xadd(...xaddArgs(stream, evt));
  await tx.exec();
}

// ---------- libri i dërgimeve ----------
// Kthen { action, row }: 'send' | 'recover' (SENDING i ngelur, pyet ofruesin) | 'sent' | 'failed' | 'busy'
async function claim(d) {
  const ins = await pool.query(
    `INSERT INTO delivery_ledger (delivery_id, notification_id, channel, state, attempt)
     VALUES ($1, $2, $3, 'SENDING', $4) ON CONFLICT (delivery_id) DO NOTHING RETURNING *`,
    [d.delivery_id, d.notification_id, d.channel, d.attempt]);
  if (ins.rowCount === 1) return { action: 'send', row: ins.rows[0] };

  const { rows } = await pool.query('SELECT * FROM delivery_ledger WHERE delivery_id = $1', [d.delivery_id]);
  const row = rows[0];
  if (row.state === 'SENT') return { action: 'sent', row };

  if (row.state === 'FAILED') {
    if (!d.redrive) return { action: 'failed', row };
    // Riderdhje nga operatori: lejohet FAILED → SENDING, kurrë pas SENT
    const up = await pool.query(
      `UPDATE delivery_ledger SET state = 'SENDING', attempt = attempt + 1, last_error = NULL, updated_at = now()
       WHERE delivery_id = $1 AND state = 'FAILED' RETURNING *`, [d.delivery_id]);
    return up.rowCount ? { action: 'send', row: up.rows[0] } : { action: 'busy', row };
  }

  // SENDING: ose dikush tjetër po e dërgon tani (busy), ose tentativa e mëparshme dështoi/vdiq (stale)
  const up = await pool.query(
    `UPDATE delivery_ledger SET attempt = attempt + 1, updated_at = now()
     WHERE delivery_id = $1 AND state = 'SENDING' AND updated_at < now() - make_interval(secs => $2)
     RETURNING *`, [d.delivery_id, STALE_SENDING_MS / 1000]);
  return up.rowCount ? { action: 'recover', row: up.rows[0] } : { action: 'busy', row };
}

async function markSent(d, attempt, providerRef) {
  await pool.query(
    `UPDATE delivery_ledger SET state = 'SENT', provider_ref = $2, last_error = NULL, updated_at = now() WHERE delivery_id = $1`,
    [d.delivery_id, providerRef]);
  stats.sent++;
  await publish(['audit.events', buildAudit({ ...d, attempt }, 'SENT', providerRef)]);
  log('sent', { delivery_id: d.delivery_id, channel: d.channel, attempt });
}

async function markDead(d, attempt, reason, lastError) {
  await pool.query(
    `UPDATE delivery_ledger SET state = 'FAILED', last_error = $2, updated_at = now() WHERE delivery_id = $1`,
    [d.delivery_id, `${reason}: ${lastError || ''}`.slice(0, 500)]);
  const dd = { ...d, attempt };
  await publish(['delivery.dead', buildDeadEvent(dd, reason, lastError)], ['audit.events', buildAudit(dd, 'DEAD', reason)]);
  stats.dead++;
  log('dead', { delivery_id: d.delivery_id, channel: d.channel, reason, attempt });
}

// ---------- ofruesi (thirrje sinkrone me timeout) ----------
async function callProvider(d) {
  const res = await fetch(`${PROVIDER_URL}/v1/send/${d.channel}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ delivery_id: d.delivery_id, recipient_id: d.recipient_id, payload: d.payload }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function providerKnows(d) {
  const res = await fetch(`${PROVIDER_URL}/v1/messages/${encodeURIComponent(d.delivery_id)}`, {
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`provider lookup status ${res.status}`);
  return (await res.json()).provider_ref || 'unknown';
}

function noteProviderFailure(channel) {
  stats.provider_errors++;
  providers[channel].failure_count++;
  providers[channel].last_failure_at = new Date().toISOString();
}

// ---------- konsumuesi ----------
async function onDelivery(evt) {
  const d = parseDelivery(evt);

  if (!DEDUP) { // matje "para idempotencës": dërgo pa e pyetur librin
    const r = await callProvider(d);
    if (r.status >= 300) throw new Error(`provider status ${r.status}`);
    stats.sent++;
    return;
  }

  const { action, row } = await claim(d);
  if (action === 'sent') {
    stats.duplicate_suppressed++;
    log('duplicate_suppressed', { delivery_id: d.delivery_id, state: row.state });
    // ripublikim i sigurt: event_id deterministik, dlq-audit e dedup-on
    await publish(['audit.events', buildAudit({ ...d, attempt: row.attempt }, 'SENT', row.provider_ref)]);
    return;
  }
  if (action === 'failed') {
    stats.duplicate_suppressed++;
    log('duplicate_suppressed', { delivery_id: d.delivery_id, state: row.state });
    // ripublikim i sigurt i delivery.dead (nëse publikimi i parë humbi para XACK)
    const prevReason = String(row.last_error || '').split(':')[0];
    const reason = ['provider_down', 'deadline', 'rejected'].includes(prevReason) ? prevReason : 'max_attempts';
    await publish(['delivery.dead', buildDeadEvent({ ...d, attempt: row.attempt }, reason, row.last_error)]);
    return;
  }
  if (action === 'busy') throw new Error('delivery in progress elsewhere, retry later');

  const attempt = row.attempt;
  const deadline = new Date(d.deadline_at).getTime();
  if (Date.now() > deadline) return markDead(d, attempt, 'deadline', 'deadline_at passed before send');

  if (action === 'recover') {
    // Tentativa e mëparshme mund ta ketë dërguar para se të vdiste: pyet ofruesin sipas referencës
    const ref = await providerKnows(d);
    if (ref) {
      stats.recovered_from_provider++;
      return markSent(d, attempt, ref);
    }
  }

  let r;
  try {
    r = await callProvider(d);
  } catch (err) {
    r = { status: 0, error: err.name === 'TimeoutError' ? 'timeout' : err.message };
  }
  if (r.status >= 200 && r.status < 300) return markSent(d, attempt, r.body.provider_ref);
  if (r.status >= 400 && r.status < 500) return markDead(d, attempt, 'rejected', `status ${r.status}`);

  noteProviderFailure(d.channel);
  const lastError = r.error || `status ${r.status}`;
  await pool.query('UPDATE delivery_ledger SET last_error = $2 WHERE delivery_id = $1', [d.delivery_id, lastError]);
  // Riprovim vetëm nëse tentativa e radhës mbaron para afatit: now + vonesë + timeout ≤ deadline_at
  if (Date.now() + RETRY_AFTER_MS + PROVIDER_TIMEOUT_MS > deadline) {
    return markDead(d, attempt, 'provider_down', lastError);
  }
  log('retry_scheduled', { delivery_id: d.delivery_id, channel: d.channel, attempt, error: lastError });
  throw new Error(`provider failed (${lastError}), will retry`);
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  for (let i = 1; ; i++) {
    try {
      await pool.query(sql);
      stats.db_ready = true;
      log('db_ready', { dedup: DEDUP });
      return;
    } catch (err) {
      log('db_not_ready', { attempt: i, error: err.message });
      await new Promise((r) => setTimeout(r, Math.min(5000, 500 * i)));
    }
  }
}

const lifecycle = createLifecycle({ pool, log, isMigrated: () => stats.db_ready });

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok',
      service: SERVICE,
      version: VERSION,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      db: stats.db_ready ? 'up' : 'down',
      redis: redis.status === 'ready' ? 'up' : 'down',
      dedup: DEDUP,
      stats: { ...stats, db_ready: undefined, ...consumer.counters },
    });
  }

  if (req.method === 'GET' && url.pathname === '/ready') {
    const r = lifecycle.readiness();
    if (r.ready) return send(res, 200, { status: 'ready', service: SERVICE, checked_at: r.checked_at });
    return problem(res, 503, 'Service Unavailable', `not ready: ${r.reasons.join('; ')}`);
  }

  if (req.method === 'GET' && url.pathname === '/v1/providers/status') {
    return send(res, 200, {
      providers: CHANNELS.map((channel) => ({
        provider: `fake-${channel}`,
        channel,
        state: 'CLOSED', // breaker-i real vjen në F5 (ADR-003)
        failure_count: providers[channel].failure_count,
        ...(providers[channel].last_failure_at ? { last_failure_at: providers[channel].last_failure_at } : {}),
      })),
    });
  }

  const m = url.pathname.match(/^\/v1\/delivery-ledger\/([^/]+)$/);
  if (req.method === 'GET' && m) {
    try {
      const { rows } = await pool.query('SELECT * FROM delivery_ledger WHERE delivery_id = $1', [decodeURIComponent(m[1])]);
      if (!rows[0]) return problem(res, 404, 'Not Found', 'unknown delivery_id');
      return send(res, 200, toDeliveryEntry(rows[0]));
    } catch (err) {
      log('ledger_read_failed', { error: err.message });
      return problem(res, 503, 'Service Unavailable', 'database unavailable');
    }
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
});

server.listen(PORT, () => log('listening', { port: PORT, dedup: DEDUP }));
const consumer = startConsumer({
  redis,
  streams: CHANNELS.map((c) => `delivery.${c}`),
  group: GROUP,
  handler: onDelivery,
  log,
  minIdleMs: RETRY_AFTER_MS,
});
migrate();

lifecycle.attach(server, {
  beforeClose: [() => consumer.stop()], // mesazhi në punë mbaron; të tjerët i merr pod-i tjetër (XAUTOCLAIM)
  afterClose: [() => pool.end(), () => redis.quit()],
});

'use strict';
// dlq-audit — DLQ, riderdhje dhe regjistri i auditimit
// Konsumues idempotent: event_id ruhet te processed_events NË TË NJËJTIN transaksion me efektin; XACK vetëm pas COMMIT.
// Riderdhja bën thirrje sinkrone te channel-workers (timeout 500 ms) që të mos riderdhet diçka tashmë SENT.

// tracing duhet të ngarkohet i pari: auto-instrumentimi arnon http, pg dhe ioredis kur ngarkohen
const { traceFields, currentTraceparent, shutdownTracing } = require('./tracing');
const metrics = require('./metrics');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const Redis = require('ioredis');
const { startConsumer } = require('./consumer');
const { createLifecycle } = require('./lifecycle');
const { fetchLedger, LedgerUnavailable } = require('./ledger-client');

const SERVICE = 'dlq-audit';
// Versioni vjen nga imazhi (Dockerfile: ARG APP_VERSION), që rolling update i një imazhi të ri të duket te /health
const VERSION = process.env.APP_VERSION || '0.5.0';
const PORT = Number(process.env.PORT || 8084);
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://dlq:dlq_dev@localhost:5432/dlq';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const CHANNEL_WORKERS_URL = process.env.CHANNEL_WORKERS_URL || 'http://localhost:8083';
const REDRIVE_DEADLINE_MS = 60 * 1000;
const STREAM_MAXLEN = '100000';
const GROUP = 'dlq-audit';
const REASONS = ['provider_down', 'deadline', 'rejected', 'max_attempts'];
const startedAt = Date.now();

const stats = { audit_written: 0, dead_written: 0, duplicates_skipped: 0, redriven: 0, db_ready: false };

// ---------- metrikat ----------
const m = {
  // SLO-1: koha nga accepted_at deri te SENT ose DLQ, për çdo dërgim (kanal)
  terminal: metrics.histogram('notification_terminal_seconds', 'Koha nga accepted_at deri në gjendjen përfundimtare (SLO-1)', ['outcome', 'channel']),
  audit: metrics.counter('audit_events_total', 'Ngjarje auditimi të regjistruara', ['state']),
  dead: metrics.counter('dlq_events_total', 'Dërgime të ardhura në DLQ', ['channel', 'reason']),
  duplicates: metrics.counter('duplicate_events_skipped_total', 'Ngjarje të dyfishta të anashkaluara (processed_events)', ['stream']),
  redrive: metrics.counter('redrive_total', 'Riderdhjet sipas rezultatit', ['result']),
  depth: metrics.gauge('dlq_depth', 'Dërgime në DLQ ende pa u riderdhur', []),
};
metrics.gauge('redis_connected', '1 kur lidhja me Redis është gati', [], (g) => g.set(redis.status === 'ready' ? 1 : 0));

// Çdo rresht logu mban trace_id (dhe span_id) të kërkesës/mesazhit aktual: kërkimi në log → gjurma në Jaeger
function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...traceFields(), ...fields }));
}

// connectionTimeoutMillis: pa të, një kërkesë pret pafundësisht kur Postgres nuk arrihet.
// statement_timeout/query_timeout (F5): edhe një pyetje që ngec ka kufi.
const pool = new Pool({ connectionString: DATABASE_URL, max: 10, connectionTimeoutMillis: 3000, statement_timeout: 5000, query_timeout: 6000 });
pool.on('error', (err) => log('db_pool_error', { error: err.message }));
// Edhe lidhja që është "e marrë hua" (pool.connect, në mes të një transaksioni) lëshon 'error' kur Postgres ndalet.
// Pa këtë dëgjues Node e rrëzon procesin ("Unhandled 'error' event"); me të, kërkesa dështon dhe procesi vazhdon.
pool.on('connect', (client) => client.on('error', (err) => log('db_client_error', { error: err.message })));
// commandTimeout: një Redis që ngec (jo që bie) nuk na bllokon. Rilidhja: backoff me jitter, tavan 2 s.
const redis = new Redis(REDIS_URL, {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  commandTimeout: 2000,
  retryStrategy: (times) => Math.round(Math.min(2000, 50 * 2 ** times) * (0.5 + Math.random() / 2)),
});
redis.on('error', (err) => log('redis_error', { error: err.message }));

// x-trace-id: klienti (ose Konsola) e merr ID-në e gjurmës dhe e gjen kërkesën në Jaeger dhe në log
function send(res, status, body, type = 'application/json') {
  const data = JSON.stringify(body);
  const { trace_id: traceId } = traceFields();
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(data), ...(traceId ? { 'x-trace-id': traceId } : {}) });
  res.end(data);
}

function problem(res, status, title, detail) {
  send(res, status, { type: 'about:blank', title, status, detail }, 'application/problem+json');
}

// ---------- konsumuesi idempotent ----------
async function onEvent(evt, msg) {
  if (!evt.event_id || !evt.notification_id) throw new Error('event without event_id/notification_id');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fresh = await client.query(
      'INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id', [evt.event_id]);
    if (fresh.rowCount === 0) {
      // 0 rreshta = dublikatë: asnjë efekt, vetëm ack
      await client.query('ROLLBACK');
      stats.duplicates_skipped++;
      m.duplicates.inc({ stream: msg.stream });
      log('duplicate_skipped', { stream: msg.stream, event_id: evt.event_id });
      return;
    }
    if (msg.stream === 'delivery.dead') {
      await client.query(
        `INSERT INTO dead_letters (delivery_id, notification_id, channel, reason, last_error, attempt, recipient_id, type, payload, dead_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (delivery_id) DO UPDATE SET reason = EXCLUDED.reason, last_error = EXCLUDED.last_error,
           attempt = EXCLUDED.attempt, dead_at = EXCLUDED.dead_at, redriven_at = NULL`,
        [evt.delivery_id, evt.notification_id, evt.channel, REASONS.includes(evt.reason) ? evt.reason : 'max_attempts',
          evt.last_error, evt.attempt || 1, evt.recipient_id, evt.type, evt.payload, evt.occurred_at]);
      stats.dead_written++;
    } else {
      await client.query(
        `INSERT INTO audit_log (event_id, notification_id, delivery_id, state, detail, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [evt.event_id, evt.notification_id, evt.delivery_id || null, evt.state, evt.detail || null, evt.occurred_at]);
      stats.audit_written++;
    }
    // SLO-1: sa zgjati nga accepted_at (rreshti ACCEPTED i auditimit) deri te SENT/DEAD i këtij dërgimi
    let acceptedAt = null;
    if (evt.state === 'SENT' || msg.stream === 'delivery.dead') {
      const acc = await client.query(
        `SELECT occurred_at FROM audit_log WHERE notification_id = $1 AND state = 'ACCEPTED' LIMIT 1`, [evt.notification_id]);
      acceptedAt = acc.rows[0] ? new Date(acc.rows[0].occurred_at).getTime() : null;
    }
    await client.query('COMMIT');
    const channel = String(evt.delivery_id || '').split(':')[1] || evt.channel || 'none';
    if (msg.stream === 'delivery.dead') {
      m.dead.inc({ channel, reason: evt.reason || 'max_attempts' });
      if (acceptedAt) m.terminal.observe({ outcome: 'dlq', channel }, Math.max(0, (new Date(evt.occurred_at).getTime() - acceptedAt) / 1000));
    } else {
      m.audit.inc({ state: evt.state || 'unknown' });
      if (evt.state === 'SENT' && acceptedAt) {
        m.terminal.observe({ outcome: 'sent', channel }, Math.max(0, (new Date(evt.occurred_at).getTime() - acceptedAt) / 1000));
      }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- riderdhja ----------
async function redrive(deliveryId) {
  const { rows } = await pool.query('SELECT * FROM dead_letters WHERE delivery_id = $1', [deliveryId]);
  const dl = rows[0];
  if (!dl) return { status: 404, detail: 'unknown delivery_id' };
  if (dl.redriven_at) return { status: 409, detail: 'already redriven' };

  // Thirrje sinkrone: operatori pret përgjigjen, dhe ne nuk lexojmë bazën e channel-workers (ADR-005)
  let entry;
  try {
    entry = await fetchLedger(CHANNEL_WORKERS_URL, deliveryId, { log });
  } catch (err) {
    if (err instanceof LedgerUnavailable) return { status: 503, detail: `channel-workers unavailable: ${err.message}` };
    throw err;
  }
  if (entry && entry.state === 'SENT') return { status: 409, detail: 'delivery already SENT, not redriving' };

  const n = dl.redrive_count + 1;
  const evt = {
    event_id: `${deliveryId}:redrive:${n}`,
    notification_id: dl.notification_id,
    occurred_at: new Date().toISOString(),
    schema_version: '1',
    delivery_id: deliveryId,
    channel: dl.channel,
    attempt: dl.attempt + 1,
    deadline_at: new Date(Date.now() + REDRIVE_DEADLINE_MS).toISOString(),
    recipient_id: dl.recipient_id,
    type: dl.type,
    payload: dl.payload,
    redrive: true,
  };
  await redis.xadd(`delivery.${dl.channel}`, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', evt.event_id, 'data', JSON.stringify(evt),
    'traceparent', currentTraceparent() || '');
  await pool.query('UPDATE dead_letters SET redriven_at = now(), redrive_count = $2 WHERE delivery_id = $1', [deliveryId, n]);
  stats.redriven++;
  log('redriven', { delivery_id: deliveryId, ledger_state: entry ? entry.state : 'none' });
  return { status: 202, body: { delivery_id: deliveryId, status: 'REDRIVING' } };
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  for (let i = 1; ; i++) {
    try {
      await pool.query(sql);
      stats.db_ready = true;
      log('db_ready');
      return;
    } catch (err) {
      log('db_not_ready', { attempt: i, error: err.message });
      await new Promise((r) => setTimeout(r, Math.min(5000, 500 * i)));
    }
  }
}

// /health nuk e prek DB-në (liveness): thellësia e DLQ llogaritet nga kontrolli periodik i readiness
let dlqDepth = null;
async function refreshDlqDepth() {
  if (!stats.db_ready) return;
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM dead_letters WHERE redriven_at IS NULL');
  dlqDepth = rows[0].n;
  m.depth.set(rows[0].n);
}

const lifecycle = createLifecycle({ pool, log, isMigrated: () => stats.db_ready, probes: [refreshDlqDepth] });

// ---------- HTTP ----------
const ROUTES = [
  [/^\/health$/, '/health'], [/^\/ready$/, '/ready'], [/^\/v1\/dlq$/, '/v1/dlq'],
  [/^\/v1\/dlq\/[^/]+\/redrive$/, '/v1/dlq/:delivery_id/redrive'],
  [/^\/v1\/audit\/notifications\/[^/]+$/, '/v1/audit/notifications/:notification_id'],
];
const server = http.createServer(metrics.instrumentHttp(ROUTES, async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok',
      service: SERVICE,
      version: VERSION,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      db: stats.db_ready ? 'up' : 'down',
      redis: redis.status === 'ready' ? 'up' : 'down',
      dlq_depth: dlqDepth,
      stats: { ...stats, db_ready: undefined, ...consumer.counters },
    });
  }

  if (req.method === 'GET' && url.pathname === '/ready') {
    const r = lifecycle.readiness();
    if (r.ready) return send(res, 200, { status: 'ready', service: SERVICE, checked_at: r.checked_at });
    return problem(res, 503, 'Service Unavailable', `not ready: ${r.reasons.join('; ')}`);
  }

  try {
    if (req.method === 'GET' && url.pathname === '/v1/dlq') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const reason = url.searchParams.get('reason');
      if (reason && !REASONS.includes(reason)) return problem(res, 400, 'Bad Request', 'unknown reason');
      const params = [limit];
      let where = '';
      if (reason) { params.push(reason); where = 'WHERE reason = $2'; }
      const { rows } = await pool.query(
        `SELECT delivery_id, notification_id, channel, reason, last_error, attempt, dead_at, redriven_at
         FROM dead_letters ${where} ORDER BY dead_at DESC LIMIT $1`, params);
      const total = await pool.query(`SELECT count(*)::int AS n FROM dead_letters ${where}`, params.slice(1));
      return send(res, 200, { items: rows, next_cursor: null, total: total.rows[0].n });
    }

    const rd = url.pathname.match(/^\/v1\/dlq\/([^/]+)\/redrive$/);
    if (req.method === 'POST' && rd) {
      const r = await redrive(decodeURIComponent(rd[1]));
      m.redrive.inc({ result: String(r.status) });
      if (r.status === 202) return send(res, 202, r.body);
      const titles = { 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' };
      return problem(res, r.status, titles[r.status], r.detail);
    }

    const au = url.pathname.match(/^\/v1\/audit\/notifications\/([^/]+)$/);
    if (req.method === 'GET' && au) {
      const id = decodeURIComponent(au[1]);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return problem(res, 404, 'Not Found', 'unknown notification_id');
      const { rows } = await pool.query(
        `SELECT event_id, delivery_id, state, detail, occurred_at FROM audit_log
         WHERE notification_id = $1 ORDER BY occurred_at, id`, [id]);
      if (!rows.length) return problem(res, 404, 'Not Found', 'unknown notification_id');
      return send(res, 200, { notification_id: id, events: rows.map((r) => ({ ...r, schema_version: '1' })) });
    }
  } catch (err) {
    log('request_failed', { path: url.pathname, error: err.message });
    return problem(res, 503, 'Service Unavailable', 'dependency unavailable');
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
}));

server.listen(PORT, () => log('listening', { port: PORT }));
const consumer = startConsumer({
  redis, streams: ['delivery.dead', 'audit.events'], group: GROUP, handler: onEvent, log, minIdleMs: 10000,
});
migrate();

lifecycle.attach(server, {
  beforeClose: [() => consumer.stop()], // mesazhi në punë mbaron; të tjerët i merr pod-i tjetër (XAUTOCLAIM)
  afterClose: [() => pool.end(), () => redis.quit(), () => shutdownTracing()],
});

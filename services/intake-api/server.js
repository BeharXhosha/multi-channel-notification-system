'use strict';
// intake-api — pranon kërkesat, idempotencë, outbox (ADR-002, ADR-004)
// POST shkruan kërkesën + çelësin + outbox në NJË transaksion; relay-i publikon outbox-in në Redis Streams.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const Redis = require('ioredis');
const { buildAcceptedEvent, buildAcceptedAudit } = require('./events');
const { createLifecycle } = require('./lifecycle');

const SERVICE = 'intake-api';
// Versioni vjen nga imazhi (Dockerfile: ARG APP_VERSION), që rolling update i një imazhi të ri të duket te /health
const VERSION = process.env.APP_VERSION || '0.3.0';
const PORT = Number(process.env.PORT || 8081);
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://intake:intake_dev@localhost:5432/intake';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const RELAY_INTERVAL_MS = Number(process.env.RELAY_INTERVAL_MS || 500);
const RELAY_BATCH = 100;
const STREAM_MAXLEN = '100000';
const MAX_BODY = 64 * 1024;
const startedAt = Date.now();

const stats = { accepted: 0, replayed: 0, outbox_published: 0, outbox_publish_errors: 0, db_ready: false };

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...fields }));
}

// connectionTimeoutMillis: pa të, një kërkesë pret pafundësisht kur Postgres nuk arrihet
const pool = new Pool({ connectionString: DATABASE_URL, max: 10, connectionTimeoutMillis: 3000 });
pool.on('error', (err) => log('db_pool_error', { error: err.message }));
// Edhe lidhja që është "e marrë hua" (pool.connect, në mes të një transaksioni) lëshon 'error' kur Postgres ndalet.
// Pa këtë dëgjues Node e rrëzon procesin ("Unhandled 'error' event"); me të, kërkesa dështon dhe procesi vazhdon.
pool.on('connect', (client) => client.on('error', (err) => log('db_client_error', { error: err.message })));

// enableOfflineQueue=false: kur Redis është poshtë, XADD dështon menjëherë dhe rreshtat mbeten në outbox
const redis = new Redis(REDIS_URL, { enableOfflineQueue: false, maxRetriesPerRequest: 1, lazyConnect: false });
redis.on('error', (err) => log('redis_error', { error: err.message }));

function send(res, status, body, type = 'application/json') {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function problem(res, status, title, detail) {
  send(res, status, { type: 'about:blank', title, status, detail }, 'application/problem+json');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve({ raw, json: JSON.parse(raw || 'null') });
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------- pranimi: një transaksion për të dhënat + outbox ----------
async function acceptNotification(key, hash, n) {
  const notification = {
    notification_id: crypto.randomUUID(),
    app_id: n.app_id,
    recipient_id: n.recipient_id,
    type: n.type,
    priority: n.priority || 'normal',
    payload: n.payload,
    accepted_at: new Date().toISOString(),
  };
  const response = {
    notification_id: notification.notification_id,
    status: 'ACCEPTED',
    accepted_at: notification.accepted_at,
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Çelësi rezervohet së pari. Dy kërkesa paralele me të njëjtin çelës: e dyta pret indeksin unik
    // dhe pas commit-it të së parës merr 0 rreshta (ON CONFLICT DO NOTHING).
    const ins = await client.query(
      `INSERT INTO idempotency_keys (key, request_hash, notification_id, response)
       VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING RETURNING key`,
      [key, hash, notification.notification_id, response],
    );
    if (ins.rowCount === 0) {
      await client.query('ROLLBACK');
      const prev = await pool.query('SELECT request_hash, response FROM idempotency_keys WHERE key = $1', [key]);
      const row = prev.rows[0];
      if (row.request_hash !== hash) return { status: 409 };
      return { status: 200, body: row.response };
    }
    await client.query(
      `INSERT INTO notification_requests (notification_id, app_id, recipient_id, type, priority, payload, accepted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [notification.notification_id, notification.app_id, notification.recipient_id, notification.type,
        notification.priority, notification.payload, notification.accepted_at],
    );
    const accepted = buildAcceptedEvent(notification);
    const audit = buildAcceptedAudit(notification);
    await client.query(
      `INSERT INTO outbox (id, topic, payload) VALUES ($1, 'notifications.accepted', $2), ($3, 'audit.events', $4)`,
      [accepted.event_id, accepted, audit.event_id, audit],
    );
    await client.query('COMMIT');
    return { status: 202, body: response };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- relay-i i outbox-it ----------
let relayRunning = false;
async function relayOnce() {
  if (relayRunning || redis.status !== 'ready' || !stats.db_ready) return;
  relayRunning = true;
  const client = await pool.connect().catch(() => null);
  if (!client) { relayRunning = false; return; }
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, topic, payload FROM outbox WHERE published_at IS NULL
       ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [RELAY_BATCH],
    );
    if (rows.length === 0) { await client.query('COMMIT'); return; }
    // Nëse procesi rrëzohet pas XADD dhe para COMMIT, rreshti publikohet sërish me të njëjtin event_id:
    // konsumuesit janë idempotentë, kështu që kjo është e sigurt (at-least-once).
    for (const r of rows) {
      await redis.xadd(r.topic, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', r.id, 'data', JSON.stringify(r.payload));
    }
    await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    await client.query('COMMIT');
    stats.outbox_published += rows.length;
    log('outbox_published', { count: rows.length });
  } catch (err) {
    stats.outbox_publish_errors++;
    await client.query('ROLLBACK').catch(() => {});
    log('outbox_publish_failed', { error: err.message });
  } finally {
    client.release();
    relayRunning = false;
  }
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

// /health nuk e prek DB-në (liveness): numri i outbox-it llogaritet nga kontrolli periodik i readiness
let outboxPending = null;
async function refreshOutboxPending() {
  if (!stats.db_ready) return;
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL');
  outboxPending = rows[0].n;
}

const lifecycle = createLifecycle({ pool, log, isMigrated: () => stats.db_ready, probes: [refreshOutboxPending] });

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
      outbox_pending: outboxPending,
      stats: { accepted: stats.accepted, replayed: stats.replayed, outbox_published: stats.outbox_published },
    });
  }

  if (req.method === 'GET' && url.pathname === '/ready') {
    const r = lifecycle.readiness();
    if (r.ready) return send(res, 200, { status: 'ready', service: SERVICE, checked_at: r.checked_at });
    return problem(res, 503, 'Service Unavailable', `not ready: ${r.reasons.join('; ')}`);
  }

  if (req.method === 'POST' && url.pathname === '/v1/notifications') {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      return problem(res, 400, 'Bad Request', 'Idempotency-Key header required (8–128 chars)');
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return problem(res, err.status || 400, err.status === 413 ? 'Payload Too Large' : 'Bad Request', err.message);
    }

    const n = body.json;
    if (!n || !n.app_id || !n.recipient_id || !n.type || !n.payload || !n.payload.body) {
      return problem(res, 400, 'Bad Request', 'app_id, recipient_id, type and payload.body are required');
    }
    if (n.priority && !['high', 'normal', 'low'].includes(n.priority)) {
      return problem(res, 400, 'Bad Request', 'priority must be high, normal or low');
    }
    if (!stats.db_ready) return problem(res, 503, 'Service Unavailable', 'database not ready');

    const hash = crypto.createHash('sha256').update(body.raw).digest('hex');
    try {
      const result = await acceptNotification(key, hash, n);
      if (result.status === 409) {
        return problem(res, 409, 'Conflict', 'Idempotency-Key already used with a different body');
      }
      if (result.status === 200) {
        stats.replayed++;
        log('idempotent_replay', { notification_id: result.body.notification_id });
        return send(res, 200, result.body);
      }
      stats.accepted++;
      log('accepted', { notification_id: result.body.notification_id, app_id: n.app_id, type: n.type });
      return send(res, 202, result.body);
    } catch (err) {
      log('accept_failed', { error: err.message });
      return problem(res, 503, 'Service Unavailable', 'could not store the request, retry with the same Idempotency-Key');
    }
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
});

server.listen(PORT, () => log('listening', { port: PORT }));
migrate();
const relayTimer = setInterval(relayOnce, RELAY_INTERVAL_MS);

lifecycle.attach(server, {
  beforeClose: [async () => {
    // Relay-i ndalet; nëse një publikim është në mes, pritet të mbarojë (rreshtat e mbetur i publikon pod-i tjetër)
    clearInterval(relayTimer);
    while (relayRunning) await new Promise((r) => setTimeout(r, 50));
  }],
  afterClose: [() => pool.end(), () => redis.quit()],
});

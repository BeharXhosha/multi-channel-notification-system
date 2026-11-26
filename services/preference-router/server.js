'use strict';
// preference-router — preferencat e marrësit dhe routing/fan-out
// Konsumon notifications.accepted, publikon një detyrë për kanal në delivery.<channel> dhe ROUTED në audit.events.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const Redis = require('ioredis');
const { startConsumer } = require('./consumer');
const { createLifecycle } = require('./lifecycle');
const { CHANNELS, parseAccepted, resolveChannels, buildDeliveryEvents, buildRoutedAudit } = require('./routing');

const SERVICE = 'preference-router';
// Versioni vjen nga imazhi (Dockerfile: ARG APP_VERSION), që rolling update i një imazhi të ri të duket te /health
const VERSION = process.env.APP_VERSION || '0.3.0';
const PORT = Number(process.env.PORT || 8082);
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://router:router_dev@localhost:5432/router';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const GROUP = 'preference-router';
const STREAM_MAXLEN = '100000';
const MAX_BODY = 64 * 1024;
const startedAt = Date.now();

const stats = { routed: 0, deliveries_published: 0, db_ready: false };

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

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

async function getPreferences(recipientId) {
  const { rows } = await pool.query(
    'SELECT recipient_id, channels, quiet_hours FROM preferences WHERE recipient_id = $1', [recipientId]);
  return rows[0] || null;
}

// ---------- konsumuesi ----------
// Pa processed_events: fan-out-i i përsëritur prodhon të njëjtat delivery_id dhe libri te channel-workers
// i ndalon dyfishimet. MULTI e bën publikimin e të gjitha kanaleve atomik në Redis.
async function onAccepted(evt) {
  const accepted = parseAccepted(evt);
  const prefs = await getPreferences(accepted.recipient_id);
  const channels = resolveChannels(prefs, accepted.type, accepted.priority);
  const deliveries = buildDeliveryEvents(accepted, channels);
  const audit = buildRoutedAudit(accepted, channels);

  const tx = redis.multi();
  for (const d of deliveries) {
    tx.xadd(d.stream, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', d.event.event_id, 'data', JSON.stringify(d.event));
  }
  tx.xadd('audit.events', 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', audit.event_id, 'data', JSON.stringify(audit));
  await tx.exec();

  stats.routed++;
  stats.deliveries_published += deliveries.length;
  log('routed', { notification_id: accepted.notification_id, recipient_id: accepted.recipient_id, channels });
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

function validPrefs(body) {
  if (!body || typeof body.channels !== 'object' || body.channels === null) return false;
  return Object.keys(body.channels).every((k) => CHANNELS.includes(k));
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
      stats: { routed: stats.routed, deliveries_published: stats.deliveries_published, ...consumer.counters },
    });
  }

  if (req.method === 'GET' && url.pathname === '/ready') {
    const r = lifecycle.readiness();
    if (r.ready) return send(res, 200, { status: 'ready', service: SERVICE, checked_at: r.checked_at });
    return problem(res, 503, 'Service Unavailable', `not ready: ${r.reasons.join('; ')}`);
  }

  try {
    const m = url.pathname.match(/^\/v1\/preferences\/([^/]+)$/);
    if (m) {
      const recipientId = decodeURIComponent(m[1]);
      if (req.method === 'GET') {
        const p = await getPreferences(recipientId);
        return p ? send(res, 200, p) : problem(res, 404, 'Not Found', 'no preferences for this recipient');
      }
      if (req.method === 'PUT') {
        const body = await readJson(req);
        if (!validPrefs(body)) return problem(res, 400, 'Bad Request', 'channels must be an object with email/sms/push');
        const { rows } = await pool.query(
          `INSERT INTO preferences (recipient_id, channels, quiet_hours) VALUES ($1, $2, $3)
           ON CONFLICT (recipient_id) DO UPDATE SET channels = EXCLUDED.channels, quiet_hours = EXCLUDED.quiet_hours, updated_at = now()
           RETURNING recipient_id, channels, quiet_hours`,
          [recipientId, body.channels, body.quiet_hours || null]);
        return send(res, 200, rows[0]);
      }
    }

    if (req.method === 'POST' && url.pathname === '/v1/routes/resolve') {
      const body = await readJson(req);
      if (!body || !body.recipient_id || !body.type || !['high', 'normal', 'low'].includes(body.priority)) {
        return problem(res, 400, 'Bad Request', 'recipient_id, type and priority (high|normal|low) are required');
      }
      const prefs = await getPreferences(body.recipient_id);
      return send(res, 200, { channels: resolveChannels(prefs, body.type, body.priority) });
    }
  } catch (err) {
    if (err.status) return problem(res, err.status, 'Bad Request', err.message);
    log('request_failed', { path: url.pathname, error: err.message });
    return problem(res, 503, 'Service Unavailable', 'database unavailable');
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
});

server.listen(PORT, () => log('listening', { port: PORT }));
const consumer = startConsumer({
  redis, streams: ['notifications.accepted'], group: GROUP, handler: onAccepted, log, minIdleMs: 10000,
});
migrate();

lifecycle.attach(server, {
  beforeClose: [() => consumer.stop()], // mesazhi në punë mbaron; të tjerët i merr pod-i tjetër (XAUTOCLAIM)
  afterClose: [() => pool.end(), () => redis.quit()],
});

'use strict';
// channel-workers — punëtorët email/SMS/push
// Konsumues idempotent: çdo detyrë kalon nga delivery_ledger (çelës unik delivery_id) PARA thirrjes te ofruesi (ADR-002).
// F5 (ADR-003): për çdo ofrues një circuit breaker dhe një token bucket. Dështim i përkohshëm → riprovim me
// exponential backoff + full jitter përmes ZSET-it delivery.retry, vetëm nëse afati lejon; përndryshe delivery.dead.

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
const { parseDelivery, toDeliveryEntry, buildAudit, buildDeadEvent, buildRetryEvent } = require('./ledger');
const { backoffDelay, CircuitBreaker, TokenBucket, STATE_VALUE } = require('./resilience');

const SERVICE = 'channel-workers';
// Versioni vjen nga imazhi (Dockerfile: ARG APP_VERSION), që rolling update i një imazhi të ri të duket te /health
const VERSION = process.env.APP_VERSION || '0.5.0';
const PORT = Number(process.env.PORT || 8083);
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://workers:workers_dev@localhost:5432/workers';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const PROVIDER_URL = process.env.PROVIDER_URL || 'http://localhost:8090';
// 3 s për ofruesin e rremë; ofruesit e vërtetë (SMTP, Twilio) marrin më shumë kohë: PROVIDER_TIMEOUT_MS=10000
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 3000);
const RECLAIM_IDLE_MS = 5000;      // XAUTOCLAIM: mesazh pa XACK më shumë se kaq = konsumuesi u rrëzua
const STALE_SENDING_MS = 4000;     // rresht SENDING më i vjetër se kaq (dhe pa riprovim të planifikuar) = punëtori vdiq
const RETRY_BASE_MS = Number(process.env.RETRY_BASE_MS || 1000);  // backoff: 1, 2, 4, 8, 16 s (tavani), me jitter
const RETRY_CAP_MS = Number(process.env.RETRY_CAP_MS || 16000);
const FIXED_RETRY_MS = 5000;       // vetëm kur RETRY_JITTER=off: si F4 (çdo dështim riprovohet pas 5 s, të gjithë njëkohësisht)
const PROVIDER_RATE_PER_S = Number(process.env.PROVIDER_RATE_PER_S || 200); // kuota për ofrues, për pod
const RETRY_KEY = 'delivery.retry'; // ZSET: score = koha kur riprovimi bëhet gati
const RETRY_PUMP_MS = 250;
// Vetëm për matje në ditar dhe te docs/chaos ("para"). Kurrë në prodhim.
const DEDUP = process.env.LEDGER_DEDUP !== 'off';
const BREAKER = process.env.CIRCUIT_BREAKER !== 'off';
const JITTER = process.env.RETRY_JITTER !== 'off';
const STREAM_MAXLEN = '100000';
const GROUP = 'channel-workers';
const CHANNELS = ['email', 'sms', 'push'];
const startedAt = Date.now();

const stats = { sent: 0, duplicate_suppressed: 0, provider_errors: 0, short_circuited: 0, retries_scheduled: 0, dead: 0, recovered_from_provider: 0, db_ready: false };

// Çdo rresht logu mban trace_id (dhe span_id) të kërkesës/mesazhit aktual: kërkimi në log → gjurma në Jaeger
function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...traceFields(), ...fields }));
}

// ---------- metrikat ----------
const m = {
  deliveries: metrics.counter('deliveries_total', 'Dërgimet sipas kanalit dhe përfundimit', ['channel', 'outcome']),
  providerDuration: metrics.histogram('provider_request_duration_seconds', 'Kohëzgjatja e thirrjes te ofruesi', ['channel', 'result']),
  breakerTransitions: metrics.counter('circuit_breaker_transitions_total', 'Ndryshimet e gjendjes së breaker-it', ['provider', 'to']),
  retryDelay: metrics.histogram('retry_delay_seconds', 'Vonesa e planifikuar e riprovimit (backoff + jitter)', ['channel'],
    [0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 32]),
  dead: metrics.counter('dead_letters_total', 'Dërgime të dërguara në DLQ', ['channel', 'reason']),
  retryQueue: metrics.gauge('retry_queue_size', 'Riprovime që presin në delivery.retry', []),
};

// ---------- breaker dhe rate limit: një për ofrues (ADR-003) ----------
const breakers = Object.fromEntries(CHANNELS.map((c) => [c, new CircuitBreaker({
  name: c,
  onStateChange: ({ name, from, to, reason }) => {
    m.breakerTransitions.inc({ provider: name, to });
    log('circuit_state', { provider: name, from, to, reason });
  },
})]));
const buckets = Object.fromEntries(CHANNELS.map((c) => [c, new TokenBucket({ ratePerS: PROVIDER_RATE_PER_S })]));
metrics.gauge('circuit_breaker_state', 'Gjendja e breaker-it: 0 CLOSED, 1 HALF_OPEN, 2 OPEN', ['provider'], (g) => {
  for (const c of CHANNELS) g.set({ provider: c }, STATE_VALUE[breakers[c].state]);
});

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

// traceparent si fushë e mesazhit: konsumuesi (dlq-audit) e vazhdon të njëjtën gjurmë
function xaddArgs(stream, evt) {
  return [stream, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'event_id', evt.event_id, 'data', JSON.stringify(evt),
    'traceparent', currentTraceparent() || ''];
}

async function publish(...pairs) {
  const tx = redis.multi();
  for (const [stream, evt] of pairs) tx.xadd(...xaddArgs(stream, evt));
  await tx.exec();
}

// ---------- libri i dërgimeve ----------
// Kthen { action, row }: 'send' | 'recover' (SENDING i ngelur, pyet ofruesin) | 'sent' | 'failed' | 'busy'
async function claim(d) {
  if (d.retry_of) {
    // Riprovim i planifikuar: e merr vetëm nëse libri është ende te tentativa që e planifikoi (compare-and-set).
    // Kopjet e dyfishta të të njëjtit riprovim nuk kalojnë: attempt është rritur tashmë.
    const up = await pool.query(
      `UPDATE delivery_ledger SET attempt = attempt + 1, next_attempt_at = NULL, updated_at = now()
       WHERE delivery_id = $1 AND state = 'SENDING' AND attempt = $2 RETURNING *`, [d.delivery_id, d.retry_of]);
    if (up.rowCount) {
      // Pas timeout-it ofruesi mund ta ketë marrë: pyete sipas referencës para se ta dërgosh sërish
      const timedOut = String(up.rows[0].last_error || '').startsWith('timeout');
      return { action: timedOut ? 'recover' : 'send', row: up.rows[0] };
    }
  }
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

  // SENDING: ose dikush tjetër po e dërgon tani ose ka planifikuar riprovim (busy), ose tentativa vdiq (stale).
  // Një riprovim i planifikuar (next_attempt_at) nuk quhet "i ngelur" para se t'i vijë koha.
  const up = await pool.query(
    `UPDATE delivery_ledger SET attempt = attempt + 1, next_attempt_at = NULL, updated_at = now()
     WHERE delivery_id = $1 AND state = 'SENDING' AND updated_at < now() - make_interval(secs => $2)
       AND (next_attempt_at IS NULL OR next_attempt_at < now() - make_interval(secs => $2))
     RETURNING *`, [d.delivery_id, STALE_SENDING_MS / 1000]);
  return up.rowCount ? { action: 'recover', row: up.rows[0] } : { action: 'busy', row };
}

async function markSent(d, attempt, providerRef) {
  await pool.query(
    `UPDATE delivery_ledger SET state = 'SENT', provider_ref = $2, last_error = NULL, next_attempt_at = NULL, updated_at = now()
     WHERE delivery_id = $1`, [d.delivery_id, providerRef]);
  stats.sent++;
  m.deliveries.inc({ channel: d.channel, outcome: 'sent' });
  await publish(['audit.events', buildAudit({ ...d, attempt }, 'SENT', providerRef)]);
  log('sent', { delivery_id: d.delivery_id, channel: d.channel, attempt });
}

async function markDead(d, attempt, reason, lastError) {
  await pool.query(
    `UPDATE delivery_ledger SET state = 'FAILED', last_error = $2, next_attempt_at = NULL, updated_at = now() WHERE delivery_id = $1`,
    [d.delivery_id, `${reason}: ${lastError || ''}`.slice(0, 500)]);
  const dd = { ...d, attempt };
  await publish(['delivery.dead', buildDeadEvent(dd, reason, lastError)], ['audit.events', buildAudit(dd, 'DEAD', reason)]);
  stats.dead++;
  m.deliveries.inc({ channel: d.channel, outcome: 'dead' });
  m.dead.inc({ channel: d.channel, reason });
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

// 2xx dhe 4xx (përveç 429) = ofruesi është shëndoshë; timeout, gabim rrjeti, 5xx, 429 = dështim për breaker-in
const providerHealthy = (status) => (status >= 200 && status < 500 && status !== 429);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- riprovimi: exponential backoff + full jitter, i kufizuar nga afati ----------
// notBefore: kur breaker-i është OPEN, riprovimi nuk planifikohet para gjysmë-hapjes (+ jitter, që të mos vijnë të gjitha njëherësh)
async function retryOrDead(d, attempt, lastError, notBefore = 0) {
  const deadline = new Date(d.deadline_at).getTime();
  const wait = Math.max(0, notBefore - Date.now());
  const delay = wait + (JITTER ? backoffDelay(attempt, { baseMs: RETRY_BASE_MS, capMs: RETRY_CAP_MS }) : FIXED_RETRY_MS);
  // Riprovim vetëm nëse tentativa e radhës mbaron para afatit: now + vonesë + timeout ≤ deadline_at (accepted_at + 55 s)
  if (Date.now() + delay + PROVIDER_TIMEOUT_MS > deadline) return markDead(d, attempt, 'provider_down', lastError);

  const dueAt = Date.now() + delay;
  await pool.query(
    `UPDATE delivery_ledger SET last_error = $2, next_attempt_at = to_timestamp($3 / 1000.0), updated_at = now()
     WHERE delivery_id = $1`, [d.delivery_id, String(lastError).slice(0, 500), dueAt]);
  const evt = buildRetryEvent(d, attempt);
  // Anëtari i ZSET-it: stream, event_id, traceparent dhe JSON-i, të ndarë me \n (skripti Lua i ndan pa e rikoduar JSON-in)
  await redis.zadd(RETRY_KEY, dueAt, [`delivery.${d.channel}`, evt.event_id, currentTraceparent() || '', JSON.stringify(evt)].join('\n'));
  stats.retries_scheduled++;
  m.deliveries.inc({ channel: d.channel, outcome: 'retry_scheduled' });
  m.retryDelay.observe({ channel: d.channel }, delay / 1000);
  log('retry_scheduled', { delivery_id: d.delivery_id, channel: d.channel, attempt, delay_ms: delay, error: lastError });
  return undefined;
}

// Lëviz riprovimet që u erdhi koha nga ZSET-i te delivery.<channel>. Atomik në Redis: ZREM + XADD në një skript,
// kështu që dy pod-e nuk e lëvizin të njëjtin riprovim dy herë dhe asnjë riprovim nuk humbet mes dy komandave.
redis.defineCommand('moveDueRetries', {
  numberOfKeys: 1,
  lua: `
    local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
    local moved = 0
    for _, m in ipairs(due) do
      if redis.call('ZREM', KEYS[1], m) == 1 then
        local a = string.find(m, '\\n', 1, true)
        local b = string.find(m, '\\n', a + 1, true)
        local c = string.find(m, '\\n', b + 1, true)
        redis.call('XADD', string.sub(m, 1, a - 1), 'MAXLEN', '~', ARGV[3], '*',
          'event_id', string.sub(m, a + 1, b - 1), 'data', string.sub(m, c + 1), 'traceparent', string.sub(m, b + 1, c - 1))
        moved = moved + 1
      end
    end
    return moved`,
});

let pumping = false;
async function pumpRetries() {
  if (pumping || redis.status !== 'ready') return;
  pumping = true;
  try {
    await redis.moveDueRetries(RETRY_KEY, Date.now(), 200, STREAM_MAXLEN);
    m.retryQueue.set(await redis.zcard(RETRY_KEY));
  } catch (err) {
    log('retry_pump_failed', { error: err.message });
  } finally {
    pumping = false;
  }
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
    m.deliveries.inc({ channel: d.channel, outcome: 'duplicate_suppressed' });
    log('duplicate_suppressed', { delivery_id: d.delivery_id, state: row.state });
    // ripublikim i sigurt: event_id deterministik, dlq-audit e dedup-on
    await publish(['audit.events', buildAudit({ ...d, attempt: row.attempt }, 'SENT', row.provider_ref)]);
    return;
  }
  if (action === 'failed') {
    stats.duplicate_suppressed++;
    m.deliveries.inc({ channel: d.channel, outcome: 'duplicate_suppressed' });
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

  // Breaker OPEN: asnjë thirrje, asnjë pritje 3 s. Riprovimi planifikohet pas gjysmë-hapjes, ose DLQ nëse afati s'e lejon.
  const breaker = breakers[d.channel];
  if (BREAKER && !breaker.allow()) {
    stats.short_circuited++;
    m.deliveries.inc({ channel: d.channel, outcome: 'short_circuited' });
    return retryOrDead(d, attempt, 'circuit_open', breaker.retryAt());
  }

  let healthy = null; // çfarë i themi breaker-it: true/false, ose null kur ofruesi nuk u thirr fare
  let r;
  try {
    if (action === 'recover') {
      // Tentativa e mëparshme mund ta ketë dërguar (vdiq ose mori timeout): pyet ofruesin sipas referencës
      const ref = await providerKnows(d).catch((err) => { throw Object.assign(err, { lookup: true }); });
      if (ref) {
        healthy = true;
        stats.recovered_from_provider++;
        return await markSent(d, attempt, ref);
      }
    }
    const wait = buckets[d.channel].take();
    if (wait > 0) {
      if (Date.now() + wait + PROVIDER_TIMEOUT_MS > deadline) {
        buckets[d.channel].refund();
        return await markDead(d, attempt, 'deadline', `rate limit wait ${wait} ms exceeds deadline`);
      }
      await sleep(wait);
    }
    const done = m.providerDuration.startTimer({ channel: d.channel });
    try {
      r = await callProvider(d);
    } catch (err) {
      r = { status: 0, error: err.name === 'TimeoutError' ? `timeout after ${PROVIDER_TIMEOUT_MS} ms` : err.message };
    }
    done({ result: r.status ? String(r.status)[0] + 'xx' : 'error' });
    healthy = providerHealthy(r.status);
  } catch (err) {
    if (!err.lookup) throw err;
    healthy = false; // pyetja te ofruesi dështoi: ofruesi është poshtë, njësoj si një dështim dërgimi
    r = { status: 0, error: err.name === 'TimeoutError' ? `timeout after ${PROVIDER_TIMEOUT_MS} ms` : err.message };
  } finally {
    if (BREAKER) breaker.record(healthy);
  }

  if (r.status >= 200 && r.status < 300) return markSent(d, attempt, r.body.provider_ref);
  if (healthy) return markDead(d, attempt, 'rejected', `status ${r.status}`);

  stats.provider_errors++;
  return retryOrDead(d, attempt, r.error || `status ${r.status}`);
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
const ROUTES = [
  [/^\/health$/, '/health'], [/^\/ready$/, '/ready'],
  [/^\/v1\/providers\/status$/, '/v1/providers/status'],
  [/^\/v1\/delivery-ledger\/[^/]+$/, '/v1/delivery-ledger/:delivery_id'],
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
      dedup: DEDUP,
      resilience: { circuit_breaker: BREAKER, retry_jitter: JITTER, rate_per_s: PROVIDER_RATE_PER_S },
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
        provider: `${channel}-provider`,
        channel,
        ...breakers[channel].status(),
        ...(BREAKER ? {} : { state: 'CLOSED' }),
      })),
    });
  }

  const lm = url.pathname.match(/^\/v1\/delivery-ledger\/([^/]+)$/);
  if (req.method === 'GET' && lm) {
    try {
      const { rows } = await pool.query('SELECT * FROM delivery_ledger WHERE delivery_id = $1', [decodeURIComponent(lm[1])]);
      if (!rows[0]) return problem(res, 404, 'Not Found', 'unknown delivery_id');
      return send(res, 200, toDeliveryEntry(rows[0]));
    } catch (err) {
      log('ledger_read_failed', { error: err.message });
      return problem(res, 503, 'Service Unavailable', 'database unavailable');
    }
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
}));

server.listen(PORT, () => log('listening', { port: PORT, dedup: DEDUP, breaker: BREAKER, jitter: JITTER }));
const consumer = startConsumer({
  redis,
  streams: CHANNELS.map((c) => `delivery.${c}`),
  group: GROUP,
  handler: onDelivery,
  log,
  minIdleMs: RECLAIM_IDLE_MS,
});
migrate();
const pumpTimer = setInterval(pumpRetries, RETRY_PUMP_MS);

lifecycle.attach(server, {
  // mesazhi në punë mbaron; të tjerët i merr pod-i tjetër (XAUTOCLAIM). Riprovimet mbeten në ZSET për pod-in tjetër.
  beforeClose: [() => clearInterval(pumpTimer), () => consumer.stop()],
  afterClose: [() => pool.end(), () => redis.quit(), () => shutdownTracing()],
});

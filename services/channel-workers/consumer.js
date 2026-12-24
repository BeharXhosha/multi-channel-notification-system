'use strict';
// Konsumues i Redis Streams me grup (at-least-once).
// - XREADGROUP ... '>' merr mesazhet e reja.
// - XAUTOCLAIM merr mesazhet që kanë ngelur pa XACK më shumë se minIdleMs (konsumues i rrëzuar ose dështim i përkohshëm).
// - XACK vetëm pasi handler-i përfundon pa gabim. Gabim = mesazhi mbetet në pritje dhe riprovohet.
// - stop() kthen një Promise që zgjidhet kur mesazhi në punë ka mbaruar: ndalja e butë (F3) nuk e ndërpret në mes.
//   Mesazhet e marra por ende pa filluar mbeten pa XACK dhe i merr një konsumues tjetër me XAUTOCLAIM.
// - F5: çdo mesazh përpunohet brenda një span-i "process <stream>", prindi i të cilit është fusha `traceparent`
//   e mesazhit (gjurma vazhdon nga shërbimi që e publikoi). Metrikat: sa mesazhe, sa zgjatën, sa ngelën në pritje.
// - F5 (bulkhead): çdo stream ka ciklin dhe lidhjen e vet. Një mesazh që ngec te delivery.sms (ofruesi nuk
//   përgjigjet, timeout 3 s) nuk i bllokon delivery.email dhe delivery.push. Brenda një stream-i, radha ruhet.
// (Kopje e qëllimshme në çdo shërbim: AGENTS.md ndalon kodin e përbashkët mes shërbimeve.)

const os = require('node:os');
const { withSpan, SpanKind } = require('./tracing');
const metrics = require('./metrics');

const messagesTotal = metrics.counter('stream_messages_total', 'Mesazhet e përpunuara nga stream-et', ['stream', 'outcome']);
const messageDuration = metrics.histogram('stream_message_duration_seconds', 'Koha e përpunimit të një mesazhi', ['stream']);
const reclaimedTotal = metrics.counter('stream_messages_reclaimed_total', 'Mesazhe të marra me XAUTOCLAIM (ridërgime)', ['stream']);
const pendingGauge = metrics.gauge('stream_pending_messages', 'Mesazhe të lexuara por pa XACK (XPENDING)', ['stream']);
const redisUp = metrics.gauge('redis_connected', '1 kur lidhja me Redis është gati', []);

function startConsumer({ redis, streams, group, handler, log, minIdleMs = 15000, count = 20, blockMs = 2000 }) {
  const consumer = `${os.hostname()}-${process.pid}`;
  // XREADGROUP BLOCK bllokon lidhjen, prandaj një lidhje e veçantë për çdo stream; commandTimeout më i gjatë se BLOCK
  const blocking = new Map(streams.map((s) => {
    const conn = redis.duplicate({ commandTimeout: blockMs + 3000 });
    conn.on('error', () => {});
    return [s, conn];
  }));
  let stopped = false;
  const counters = { processed: 0, failed: 0, reclaimed: 0 };

  async function ensureGroup(s) {
    try {
      await redis.xgroup('CREATE', s, group, '0', 'MKSTREAM');
      log('group_created', { stream: s, group });
    } catch (err) {
      if (!String(err.message).includes('BUSYGROUP')) throw err;
    }
  }

  function toMessage(stream, [id, fields]) {
    const f = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
    let data = null;
    try { data = JSON.parse(f.data); } catch { /* mesazh i keq */ }
    return { stream, id, eventId: f.event_id, traceparent: f.traceparent || null, data };
  }

  function handle(msg) {
    const attributes = { 'messaging.system': 'redis', 'messaging.destination.name': msg.stream, 'messaging.message.id': msg.id };
    if (msg.eventId) attributes['messaging.event_id'] = msg.eventId;
    return withSpan(`process ${msg.stream}`, { traceparent: msg.traceparent, kind: SpanKind.CONSUMER, attributes }, async (span) => {
      const done = messageDuration.startTimer({ stream: msg.stream });
      try {
        if (!msg.data) {
          log('message_malformed', { stream: msg.stream, id: msg.id });
        } else {
          await handler(msg.data, msg);
        }
        await redis.xack(msg.stream, group, msg.id);
        counters.processed++;
        messagesTotal.inc({ stream: msg.stream, outcome: 'ok' });
      } catch (err) {
        counters.failed++;
        messagesTotal.inc({ stream: msg.stream, outcome: 'error' });
        span.recordException(err);
        log('message_failed', { stream: msg.stream, id: msg.id, event_id: msg.eventId, error: err.message });
      } finally {
        done();
      }
    }).catch(() => {}); // gabimi është regjistruar më lart; mesazhi mbetet pa XACK dhe riprovohet
  }

  async function reclaim(s) {
    const res = await redis.xautoclaim(s, group, consumer, minIdleMs, '0-0', 'COUNT', count);
    const entries = (res && res[1]) || [];
    for (const e of entries) {
      if (stopped) return;
      if (!e || !e[1]) continue; // mesazh i fshirë nga MAXLEN
      counters.reclaimed++;
      reclaimedTotal.inc({ stream: s });
      await handle(toMessage(s, e));
    }
    const pending = await redis.xpending(s, group);
    pendingGauge.set({ stream: s }, Number((pending && pending[0]) || 0));
  }

  // Një cikël për stream (bulkhead): lexon, përpunon me radhë, merr mbrapsht mesazhet e ngelura
  async function loop(s) {
    const conn = blocking.get(s);
    let lastReclaim = 0;
    let errors = 0; // gabime radhazi (Redis poshtë): pritja rritet 0,25 → 0,5 → 1 → 2 s, me jitter
    while (!stopped) {
      try {
        redisUp.set(redis.status === 'ready' ? 1 : 0);
        if (redis.status !== 'ready') { await sleep(500); continue; }
        await ensureGroup(s);
        while (!stopped) {
          if (Date.now() - lastReclaim > Math.min(minIdleMs, 5000)) {
            lastReclaim = Date.now();
            await reclaim(s);
          }
          redisUp.set(redis.status === 'ready' ? 1 : 0);
          const res = await conn.xreadgroup('GROUP', group, consumer, 'COUNT', count, 'BLOCK', blockMs, 'STREAMS', s, '>');
          errors = 0;
          if (!res) continue;
          for (const [stream, entries] of res) {
            for (const e of entries) {
              if (stopped) break;
              await handle(toMessage(stream, e));
            }
          }
        }
      } catch (err) {
        if (stopped) break;
        errors++;
        redisUp.set(redis.status === 'ready' ? 1 : 0);
        const wait = Math.round(Math.min(2000, 250 * 2 ** (errors - 1)) * (0.5 + Math.random() / 2)); // "equal jitter"
        log('consumer_error', { stream: s, error: err.message, retry_in_ms: wait });
        await sleep(wait);
      }
    }
  }

  log('consumer_started', { streams, group, consumer });
  const finished = Promise.all(streams.map((s) => loop(s)));
  return {
    counters,
    async stop() {
      stopped = true;
      for (const conn of blocking.values()) conn.disconnect(); // ndërpret XREADGROUP BLOCK
      await finished;
      log('consumer_stopped', counters);
    },
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = { startConsumer };

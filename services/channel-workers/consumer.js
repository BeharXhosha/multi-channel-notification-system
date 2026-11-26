'use strict';
// Konsumues i Redis Streams me grup (at-least-once).
// - XREADGROUP ... '>' merr mesazhet e reja.
// - XAUTOCLAIM merr mesazhet që kanë ngelur pa XACK më shumë se minIdleMs (konsumues i rrëzuar ose dështim i përkohshëm).
// - XACK vetëm pasi handler-i përfundon pa gabim. Gabim = mesazhi mbetet në pritje dhe riprovohet.
// - stop() kthen një Promise që zgjidhet kur mesazhi në punë ka mbaruar: ndalja e butë (F3) nuk e ndërpret në mes.
//   Mesazhet e marra por ende pa filluar mbeten pa XACK dhe i merr një konsumues tjetër me XAUTOCLAIM.
// (Kopje e qëllimshme në çdo shërbim: AGENTS.md ndalon kodin e përbashkët mes shërbimeve.)

const os = require('node:os');

function startConsumer({ redis, streams, group, handler, log, minIdleMs = 15000, count = 20, blockMs = 2000 }) {
  const consumer = `${os.hostname()}-${process.pid}`;
  const blocking = redis.duplicate(); // XREADGROUP BLOCK bllokon lidhjen, prandaj lidhje e veçantë
  blocking.on('error', () => {});
  let stopped = false;
  const counters = { processed: 0, failed: 0, reclaimed: 0 };

  async function ensureGroups() {
    for (const s of streams) {
      try {
        await redis.xgroup('CREATE', s, group, '0', 'MKSTREAM');
        log('group_created', { stream: s, group });
      } catch (err) {
        if (!String(err.message).includes('BUSYGROUP')) throw err;
      }
    }
  }

  function toMessage(stream, [id, fields]) {
    const f = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
    let data = null;
    try { data = JSON.parse(f.data); } catch { /* mesazh i keq */ }
    return { stream, id, eventId: f.event_id, data };
  }

  async function handle(msg) {
    try {
      if (!msg.data) {
        log('message_malformed', { stream: msg.stream, id: msg.id });
      } else {
        await handler(msg.data, msg);
      }
      await redis.xack(msg.stream, group, msg.id);
      counters.processed++;
    } catch (err) {
      counters.failed++;
      log('message_failed', { stream: msg.stream, id: msg.id, event_id: msg.eventId, error: err.message });
    }
  }

  async function reclaim() {
    for (const s of streams) {
      const res = await redis.xautoclaim(s, group, consumer, minIdleMs, '0-0', 'COUNT', count);
      const entries = (res && res[1]) || [];
      for (const e of entries) {
        if (stopped) return;
        if (!e || !e[1]) continue; // mesazh i fshirë nga MAXLEN
        counters.reclaimed++;
        await handle(toMessage(s, e));
      }
    }
  }

  async function loop() {
    let lastReclaim = 0;
    while (!stopped) {
      try {
        if (redis.status !== 'ready') { await sleep(500); continue; }
        await ensureGroups();
        while (!stopped) {
          if (Date.now() - lastReclaim > Math.min(minIdleMs, 5000)) {
            lastReclaim = Date.now();
            await reclaim();
          }
          const res = await blocking.xreadgroup(
            'GROUP', group, consumer, 'COUNT', count, 'BLOCK', blockMs,
            'STREAMS', ...streams, ...streams.map(() => '>'),
          );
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
        log('consumer_error', { error: err.message });
        await sleep(1000);
      }
    }
  }

  log('consumer_started', { streams, group, consumer });
  const finished = loop();
  return {
    counters,
    async stop() {
      stopped = true;
      blocking.disconnect(); // ndërpret XREADGROUP BLOCK
      await finished;
      log('consumer_stopped', counters);
    },
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = { startConsumer };

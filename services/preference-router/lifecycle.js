'use strict';
// Cikli i jetës së procesit: liveness, readiness dhe ndalja e butë (F3, ADR-008).
// (Kopje e qëllimshme në çdo shërbim: AGENTS.md ndalon kodin e përbashkët mes shërbimeve.)
//
// - Liveness  (GET /health): "procesi jeton dhe event loop-i përgjigjet". NUK prek DB-në ose shërbimet e tjera,
//   përndryshe një rënie e Postgres do t'i rinisë të gjitha pod-et pa asnjë dobi.
// - Readiness (GET /ready):  "mund t'u shërbej kërkesave të mia tani": DB përgjigjet te SELECT 1 brenda 1 s,
//   skema është krijuar, dhe procesi nuk po ndalet. Kur është 503, Kubernetes e heq pod-in nga Service-i.
// - SIGTERM: readiness → 503, përgjigjet marrin "Connection: close" (klienti hap lidhje të re te një pod tjetër),
//   pas DRAIN_MS mbyllet serveri (pret kërkesat në punë), pastaj konsumuesit dhe lidhjet. Afati: SHUTDOWN_GRACE_MS.

const CHECK_INTERVAL_MS = 2000;
const CHECK_TIMEOUT_MS = 1000;
const DRAIN_MS = Number(process.env.DRAIN_MS || 2000);
const SHUTDOWN_GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS || 20000);

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timeout after ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pool: pg.Pool; isMigrated: () => bool; probes: funksione async që thirren pas çdo SELECT 1 të suksesshëm
// (p.sh. numërimi i outbox-it për /health, që /health të mos e prekë kurrë DB-në vetë).
function createLifecycle({ pool, log, isMigrated, probes = [] }) {
  const state = { dbOk: false, lastError: 'not checked yet', checkedAt: null, shuttingDown: false };

  async function check() {
    try {
      await withTimeout(pool.query('SELECT 1'), CHECK_TIMEOUT_MS, 'db check');
      if (!state.dbOk) log('db_reachable');
      state.dbOk = true;
      state.lastError = null;
      for (const p of probes) await withTimeout(p(), CHECK_TIMEOUT_MS, 'probe').catch(() => {});
    } catch (err) {
      if (state.dbOk) log('db_unreachable', { error: err.message });
      state.dbOk = false;
      state.lastError = err.message;
    }
    state.checkedAt = new Date().toISOString();
  }
  const checkTimer = setInterval(check, CHECK_INTERVAL_MS);
  check();

  function readiness() {
    const reasons = [];
    if (state.shuttingDown) reasons.push('shutting down');
    if (!isMigrated()) reasons.push('schema not ready');
    if (!state.dbOk) reasons.push(`database: ${state.lastError}`);
    return { ready: reasons.length === 0, reasons, checked_at: state.checkedAt };
  }

  // Lidh serverin HTTP: "Connection: close" gjatë ndaljes dhe ndalja e butë me SIGTERM/SIGINT.
  // steps.beforeClose: ndalen burimet e punës (konsumuesi, relay-i); steps.afterClose: mbyllen lidhjet (DB, Redis).
  function attach(server, { beforeClose = [], afterClose = [] } = {}) {
    server.prependListener('request', (req, res) => {
      if (state.shuttingDown) res.setHeader('connection', 'close');
    });

    let started = false;
    async function shutdown(signal) {
      if (started) return;
      started = true;
      state.shuttingDown = true;
      clearInterval(checkTimer);
      log('shutdown_started', { signal, drain_ms: DRAIN_MS, grace_ms: SHUTDOWN_GRACE_MS });
      setTimeout(() => { log('shutdown_forced'); process.exit(1); }, SHUTDOWN_GRACE_MS).unref();
      const run = async (fns) => {
        for (const fn of fns) await fn().catch((err) => log('shutdown_step_failed', { error: err.message }));
      };
      await run(beforeClose);
      // Kërkesat që vijnë tani marrin përgjigje me "Connection: close"; pastaj serveri nuk pranon më lidhje.
      await sleep(DRAIN_MS);
      await new Promise((resolve) => server.close(resolve)); // pret kërkesat në punë, mbyll lidhjet idle
      await run(afterClose);
      log('shutdown_complete');
      process.exit(0);
    }
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  return { state, readiness, attach };
}

module.exports = { createLifecycle, withTimeout };

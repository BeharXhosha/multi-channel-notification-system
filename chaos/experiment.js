'use strict';
// Eksperiment chaos me matje (F5). Pa varësi: vetëm Node 22 dhe Docker Compose.
//
// Dërgon njoftime me ritëm të qëndrueshëm, prish diçka në sekondën --fault-at për --fault-for sekonda,
// pastaj pret sa çdo dërgim të arrijë SENT ose DLQ dhe mat, për fazat PARA / GJATË / PAS prishjes:
//   - pranimi: % jo-5xx dhe p95 i POST /v1/notifications (SLO-3)
//   - koha deri në SENT/DLQ për çdo kanal: p50, p95, maksimumi dhe % brenda 60 s (SLO-1)
//   - dyfishimet te marrësi (SLO-2), thirrjet që ranë te ofruesi i prishur, sa zgjati rikuperimi
//
// Prishjet:
//   provider-hang:<kanal>    ofruesi i kanalit nuk përgjigjet (30 s), thirrësi duhet ta presë me timeout
//   provider-error:<kanal>   ofruesi kthen 503 menjëherë
//   stop:<shërbim>           docker compose stop <shërbim> … docker compose start <shërbim> (p.sh. stop:redis)
//
// Shembull:
//   node chaos/experiment.js --name redis-30s --fault stop:redis --rps 10 --duration 75 --fault-at 15 --fault-for 30

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const NAME = args.name || 'experiment';
const FAULT = args.fault || 'none';
const RPS = Number(args.rps || 10);
const DURATION_S = Number(args.duration || 75);
const FAULT_AT_S = Number(args['fault-at'] || 15);
const FAULT_FOR_S = Number(args['fault-for'] || 30);
const OUT = args.out || path.join('docs', 'measurements', 'f5', `${NAME}.json`);
const INTAKE = process.env.INTAKE_URL || 'http://localhost:8081';
const ROUTER = process.env.ROUTER_URL || 'http://localhost:8082';
const AUDIT = process.env.AUDIT_URL || 'http://localhost:8084';
const PROVIDER = process.env.PROVIDER_URL || 'http://localhost:8090';
const WORKERS = process.env.WORKERS_URL || 'http://localhost:8083';
const RECIPIENTS = 10;
const CHANNELS = ['email', 'sms', 'push'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const rel = (t) => Math.round((t - t0) / 100) / 10; // sekonda nga nisja, 1 shifër pas presjes
const say = (msg) => console.log(`[${String(rel(Date.now())).padStart(5)} s] ${msg}`);

async function json(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 5000) });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

function compose(...a) {
  execFileSync('docker', ['compose', ...a], { stdio: ['ignore', 'ignore', 'inherit'] });
}

const faults = {
  'provider-hang': (ch) => ({
    start: () => json(`${PROVIDER}/admin/fail`, { method: 'POST', body: JSON.stringify({ channel: ch, on: true, mode: 'hang' }) }),
    stop: () => json(`${PROVIDER}/admin/fail`, { method: 'POST', body: JSON.stringify({ channel: ch, on: false }) }),
  }),
  'provider-error': (ch) => ({
    start: () => json(`${PROVIDER}/admin/fail`, { method: 'POST', body: JSON.stringify({ channel: ch, on: true, mode: 'error' }) }),
    stop: () => json(`${PROVIDER}/admin/fail`, { method: 'POST', body: JSON.stringify({ channel: ch, on: false }) }),
  }),
  stop: (svc) => ({ start: async () => compose('stop', svc), stop: async () => compose('start', svc) }),
  none: () => ({ start: async () => {}, stop: async () => {} }),
};

function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);

async function main() {
  const [kind, target] = FAULT.split(':');
  if (!faults[kind]) throw new Error(`prishje e panjohur: ${FAULT}`);
  const fault = faults[kind](target);

  // Përgatitja: 10 marrës me të tre kanalet, numëruesit e ofruesit në zero
  for (let i = 0; i < RECIPIENTS; i++) {
    await json(`${ROUTER}/v1/preferences/chaos-${i}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channels: { email: { enabled: true }, sms: { enabled: true }, push: { enabled: true } } }),
    });
  }
  await json(`${PROVIDER}/admin/reset`, { method: 'POST' });
  const health = (await json(`${WORKERS}/health`)).body || {};
  say(`eksperimenti "${NAME}": ${RPS} njoftime/s për ${DURATION_S} s, prishja ${FAULT} në ${FAULT_AT_S}–${FAULT_AT_S + FAULT_FOR_S} s`);
  say(`channel-workers ${health.version || '?'} ${JSON.stringify(health.resilience || { circuit_breaker: 'n/a (F4)' })}`);

  const sent = []; // { t, status, ms, id, accepted_at }
  let faultStart = null;
  let faultEnd = null;
  let providerAtFaultEnd = null;
  const timeline = [];

  const faultTimer = (async () => {
    await sleep(FAULT_AT_S * 1000);
    faultStart = Date.now();
    say(`PRISHJA FILLON: ${FAULT}`);
    await fault.start();
    timeline.push({ at_s: rel(faultStart), event: `fault_start ${FAULT}` });
    await sleep(Math.max(0, FAULT_FOR_S * 1000 - (Date.now() - faultStart)));
    providerAtFaultEnd = (await json(`${PROVIDER}/admin/sent`).catch(() => ({ body: null }))).body;
    await fault.stop();
    faultEnd = Date.now();
    timeline.push({ at_s: rel(faultEnd), event: 'fault_end' });
    say('PRISHJA MBARON: sistemi duhet të rikuperohet vetë');
  })();

  // Ngarkesa: një kërkesë çdo 1000/RPS ms, pa pritur përgjigjen e së mëparshmes
  const inflight = [];
  const total = RPS * DURATION_S;
  for (let i = 0; i < total; i++) {
    const due = t0 + (i * 1000) / RPS;
    if (due > Date.now()) await sleep(due - Date.now());
    const t = Date.now();
    inflight.push((async () => {
      const r = await fetch(`${INTAKE}/v1/notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': `chaos-${NAME}-${crypto.randomUUID()}` },
        body: JSON.stringify({ app_id: 'chaos', recipient_id: `chaos-${i % RECIPIENTS}`, type: 'order', payload: { body: `chaos ${NAME} #${i}` } }),
        signal: AbortSignal.timeout(5000),
      }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }))
        .catch((err) => ({ status: 0, error: err.message }));
      sent.push({ t, status: r.status, ms: Date.now() - t, id: r.body && r.body.notification_id, accepted_at: r.body && r.body.accepted_at });
    })());
    if (i % (RPS * 10) === 0 && i > 0) say(`${i} njoftime të dërguara`);
  }
  await Promise.all(inflight);
  await faultTimer;
  say(`ngarkesa mbaroi: ${sent.length} kërkesa; pres sa çdo dërgim të arrijë SENT ose DLQ (deri në 120 s)`);

  // Gjendja përfundimtare për çdo dërgim, nga regjistri i auditimit të dlq-audit
  const accepted = sent.filter((s) => s.status === 202 && s.id);
  const terminal = new Map(); // delivery_id → { state, at }
  const deadlineWait = Date.now() + 120000;
  while (Date.now() < deadlineWait) {
    const missing = accepted.filter((a) => CHANNELS.some((c) => !terminal.has(`${a.id}:${c}`)));
    if (!missing.length) break;
    for (let i = 0; i < missing.length; i += 25) {
      await Promise.all(missing.slice(i, i + 25).map(async (a) => {
        const r = await json(`${AUDIT}/v1/audit/notifications/${a.id}`).catch(() => ({ status: 0 }));
        if (r.status !== 200) return;
        for (const e of r.body.events) {
          if (e.delivery_id && (e.state === 'SENT' || e.state === 'DEAD') && !terminal.has(e.delivery_id)) {
            terminal.set(e.delivery_id, { state: e.state, at: new Date(e.occurred_at).getTime() });
          }
        }
      }));
    }
    const left = accepted.length * CHANNELS.length - terminal.size;
    if (left > 0) { say(`ende ${left} dërgime pa gjendje përfundimtare`); await sleep(3000); }
  }
  const provider = (await json(`${PROVIDER}/admin/sent`)).body;

  // ---------- llogaritjet ----------
  const phaseOf = (t) => (t < faultStart ? 'para' : t < faultEnd ? 'gjate' : 'pas');
  const phases = ['para', 'gjate', 'pas'];
  const intake = Object.fromEntries(phases.map((p) => {
    const rows = sent.filter((s) => phaseOf(s.t) === p);
    const ok = rows.filter((s) => s.status > 0 && s.status < 500).length;
    return [p, { requests: rows.length, ok_pct: rows.length ? r1((100 * ok) / rows.length) : null, p95_ms: pct(rows.map((s) => s.ms), 95), max_ms: rows.length ? Math.max(...rows.map((s) => s.ms)) : null }];
  }));

  const delivery = {};
  for (const p of phases) {
    delivery[p] = {};
    for (const c of CHANNELS) {
      const rows = accepted.filter((a) => phaseOf(a.t) === p).map((a) => ({ a, tr: terminal.get(`${a.id}:${c}`) }));
      const lat = rows.filter((x) => x.tr).map((x) => (x.tr.at - new Date(x.a.accepted_at).getTime()) / 1000);
      delivery[p][c] = {
        deliveries: rows.length,
        sent: rows.filter((x) => x.tr && x.tr.state === 'SENT').length,
        dlq: rows.filter((x) => x.tr && x.tr.state === 'DEAD').length,
        no_terminal: rows.filter((x) => !x.tr).length,
        within_60s_pct: rows.length ? r1((100 * lat.filter((l) => l <= 60).length) / rows.length) : null,
        p50_s: r1(pct(lat, 50)), p95_s: r1(pct(lat, 95)), max_s: r1(lat.length ? Math.max(...lat) : null),
      };
    }
  }

  // Rikuperimi: sa sekonda pas mbarimit të prishjes arriti gjendjen përfundimtare dërgimi i fundit
  // i pranuar para mbarimit të prishjes (= backlog-u u zbraz)
  const backlog = accepted.filter((a) => a.t < faultEnd)
    .flatMap((a) => CHANNELS.map((c) => terminal.get(`${a.id}:${c}`)).filter(Boolean).map((tr) => tr.at));
  const recoverySeconds = backlog.length ? r1(Math.max(0, (Math.max(...backlog) - faultEnd) / 1000)) : null;

  const result = {
    name: NAME,
    measured_at: new Date(t0).toISOString(),
    fault: FAULT,
    load: { rps: RPS, duration_s: DURATION_S, fault_at_s: FAULT_AT_S, fault_for_s: FAULT_FOR_S, recipients: RECIPIENTS },
    channel_workers: { version: health.version || null, resilience: health.resilience || null },
    intake,
    delivery,
    recovery_s: recoverySeconds,
    provider: {
      duplicates: provider.duplicates,
      failed_calls_total: provider.failed_calls,
      failed_calls_during_fault: providerAtFaultEnd ? providerAtFaultEnd.failed_calls : null,
      ok_calls: provider.ok_calls,
      unique_deliveries: provider.unique_deliveries,
    },
    timeline,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);

  // ---------- përmbledhja ----------
  console.log(`\nPranimi (POST /v1/notifications)`);
  console.log('| faza | kërkesa | jo-5xx | p95 | max |\n|---|---:|---:|---:|---:|');
  for (const p of phases) console.log(`| ${p} | ${intake[p].requests} | ${intake[p].ok_pct} % | ${intake[p].p95_ms} ms | ${intake[p].max_ms} ms |`);
  console.log(`\nKoha deri në SENT/DLQ (s), sipas fazës kur u pranua njoftimi`);
  console.log('| faza | kanali | dërgime | SENT | DLQ | pa gjendje | ≤ 60 s | p50 | p95 | max |\n|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const p of phases) {
    for (const c of CHANNELS) {
      const d = delivery[p][c];
      console.log(`| ${p} | ${c} | ${d.deliveries} | ${d.sent} | ${d.dlq} | ${d.no_terminal} | ${d.within_60s_pct} % | ${d.p50_s} s | ${d.p95_s} s | ${d.max_s} s |`);
    }
  }
  console.log(`\nRikuperimi pas mbarimit të prishjes: ${recoverySeconds} s`);
  console.log(`Dyfishime te marrësi: ${provider.duplicates}`);
  console.log(`Thirrje te ofruesi i prishur gjatë prishjes: ${JSON.stringify(result.provider.failed_calls_during_fault)}`);
  console.log(`Rezultati: ${OUT}`);
}

main().catch((err) => { console.error(err); process.exit(1); });

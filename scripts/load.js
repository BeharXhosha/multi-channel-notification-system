'use strict';
// Gjenerues ngarkese për matjen e rolling update (F3, docs/rolling-update.md). Pa varësi të jashtme.
// Dërgon POST /v1/notifications me ritëm fiks (open-loop) dhe numëron çdo përgjigje sipas statusit.
// Klienti përdor lidhje keep-alive si një klient i vërtetë: pikërisht këto "thyhen" kur një pod ndalet keq.
//
//   node scripts/load.js --url http://127.0.0.1:30081 --rps 50 --duration 60 [--out rezultati.json] [--quiet]
//
// Gabimet ndahen në: 5xx (serveri u përgjigj me gabim) dhe gabime lidhjeje (ECONNREFUSED, ECONNRESET, timeout),
// sepse të dyja janë kërkesa të dështuara për klientin.

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const URL_ = new URL(arg('url', 'http://127.0.0.1:30081'));
const RPS = Number(arg('rps', 50));
const DURATION_S = Number(arg('duration', 60));
const OUT = arg('out', null);
const QUIET = arg('quiet', false) === true;
const TIMEOUT_MS = 5000;

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const run = crypto.randomBytes(4).toString('hex');

const r = {
  url: URL_.origin, rps_target: RPS, duration_s: DURATION_S, started_at: new Date().toISOString(),
  sent: 0, done: 0, ok_2xx: 0, client_4xx: 0, server_5xx: 0, conn_errors: 0,
  by_status: {}, by_error: {}, latencies: [], timeline: [],
};
let second = { t: 0, sent: 0, ok: 0, s5xx: 0, err: 0 };

function finish(kind, key, ms) {
  r.done++;
  if (ms !== undefined) r.latencies.push(ms);
  if (kind === 'status') {
    r.by_status[key] = (r.by_status[key] || 0) + 1;
    if (key >= 200 && key < 300) { r.ok_2xx++; second.ok++; } else if (key >= 500) { r.server_5xx++; second.s5xx++; } else r.client_4xx++;
  } else {
    r.conn_errors++;
    second.err++;
    r.by_error[key] = (r.by_error[key] || 0) + 1;
  }
}

function sendOne(n) {
  const body = JSON.stringify({
    app_id: 'load-test', recipient_id: `user-${n % 500}`, type: 'promo', payload: { body: `ngarkesë ${n}` },
  });
  const t0 = process.hrtime.bigint();
  const req = http.request({
    host: URL_.hostname, port: URL_.port, path: '/v1/notifications', method: 'POST', agent, timeout: TIMEOUT_MS,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'idempotency-key': `load-${run}-${n}`,
    },
  }, (res) => {
    res.resume();
    res.on('end', () => finish('status', res.statusCode, Number(process.hrtime.bigint() - t0) / 1e6));
  });
  let failed = false;
  const fail = (code) => { if (!failed) { failed = true; finish('error', code); } };
  req.on('timeout', () => { req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })); });
  req.on('error', (err) => fail(err.code || err.message));
  req.end(body);
}

function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10;
}

const start = Date.now();
let n = 0;
const interval = 1000 / RPS;
// Ritëm fiks: kërkesa i-të nis në start + i·interval, pavarësisht sa zgjasin të tjerat
const tick = setInterval(() => {
  const due = Math.floor((Date.now() - start) / interval);
  while (n < due && Date.now() - start < DURATION_S * 1000) { sendOne(n++); r.sent++; second.sent++; }
}, 5);

const report = setInterval(() => {
  second.t = Math.round((Date.now() - start) / 1000);
  r.timeline.push(second);
  if (!QUIET) {
    console.log(`t=${String(second.t).padStart(3)}s  dërguar=${second.sent}  2xx=${second.ok}  5xx=${second.s5xx}  gabime-lidhjeje=${second.err}`);
  }
  second = { t: 0, sent: 0, ok: 0, s5xx: 0, err: 0 };
}, 1000);

setTimeout(async () => {
  clearInterval(tick);
  // prit kërkesat që janë ende në rrugë (deri në timeout)
  const deadline = Date.now() + TIMEOUT_MS + 500;
  while (r.done < r.sent && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
  clearInterval(report);
  agent.destroy();
  const summary = {
    url: r.url, rps_target: r.rps_target, duration_s: r.duration_s, started_at: r.started_at,
    sent: r.sent, ok_2xx: r.ok_2xx, client_4xx: r.client_4xx, server_5xx: r.server_5xx, conn_errors: r.conn_errors,
    lost: r.sent - r.done, by_status: r.by_status, by_error: r.by_error,
    latency_ms: { p50: pct(r.latencies, 50), p95: pct(r.latencies, 95), p99: pct(r.latencies, 99), max: pct(r.latencies, 100) },
    timeline: r.timeline,
  };
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
  console.log(`\nKërkesa: ${summary.sent} · 2xx: ${summary.ok_2xx} · 5xx: ${summary.server_5xx} · gabime lidhjeje: ${summary.conn_errors}` +
    ` · 4xx: ${summary.client_4xx} · p50 ${summary.latency_ms.p50} ms · p99 ${summary.latency_ms.p99} ms`);
  if (Object.keys(summary.by_error).length) console.log(`Gabimet e lidhjes: ${JSON.stringify(summary.by_error)}`);
  process.exit(0);
}, DURATION_S * 1000);

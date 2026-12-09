'use strict';
// Paneli i demove për videon: të njëjtat prova si scripts/demo/*.sh, por me butona në browser.
// Nisja (nga rrënja e repos, pasi `docker compose up -d --wait`):  npm run demo  →  http://localhost:8099
// F3 (Kubernetes, pas `bash scripts/deploy-kind.sh`):                                    →  http://localhost:8099/k8s
// Konsola (sistemi si nga një klient i vërtetë; NOTIF_TARGET=k8s për cluster-in)          →  http://localhost:8099/console
// Nuk është shërbim i sistemit: thërret API-të publike (8081–8084, 8090) dhe `docker compose` si skriptet.
// Pa varësi të jashtme (vetëm Node 22).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const k8s = require('./k8s');
const konsola = require('./console');

const PORT = Number(process.env.DEMO_PORT || 8099);
const ROOT = path.join(__dirname, '..', '..');
const EVENTS_FILE = path.join(ROOT, 'services', 'intake-api', 'events.js');
const URLS = {
  intake: 'http://127.0.0.1:8081',
  router: 'http://127.0.0.1:8082',
  workers: 'http://127.0.0.1:8083',
  dlq: 'http://127.0.0.1:8084',
  provider: 'http://127.0.0.1:8090',
};
const STREAMS = ['delivery.email', 'delivery.sms', 'delivery.push'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, { input, timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd: ROOT, timeout, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, code: err ? err.code : 0, out: String(stdout), err: String(stderr) }));
    if (input !== undefined) { child.stdin.end(input); }
  });
}
const compose = (args, opts) => run('docker', ['compose', ...args], opts);

async function getJson(url, ms = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

async function postJson(url, body, headers = {}) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    return { status: 0, body: { error: err.message } };
  }
}

function sendNotification(key, n) {
  return postJson(`${URLS.intake}/v1/notifications`, {
    app_id: 'app-123', recipient_id: `user-${n}`, type: 'promo', payload: { body: `Mesazhi ${n}` },
  }, { 'Idempotency-Key': key });
}

const newKey = (prefix) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

async function providerStats() {
  const r = await getJson(`${URLS.provider}/admin/sent`);
  return r.body;
}

// ---------- gjendja live (lexohet nga faqja çdo ~1,5 s) ----------
const lag = { at: 0, values: null, busy: false };
async function refreshLag() {
  if (lag.busy) return;
  lag.busy = true;
  try {
    const script = STREAMS.map((s) => `echo "#${s}"; redis-cli XINFO GROUPS ${s}`).join('; ');
    const r = await compose(['exec', '-T', 'redis', 'sh', '-c', script], { timeout: 8000 });
    if (!r.ok) { lag.values = null; return; }
    const values = {};
    let current = null; let group = null; let want = null;
    for (const line of r.out.split(/\r?\n/)) {
      if (line.startsWith('#')) { current = line.slice(1); values[current] = { lag: 0, pending: 0 }; continue; }
      if (!current) continue;
      if (want) {
        if (want === 'name') group = line;
        else if (group === 'channel-workers') values[current][want] += Number(line) || 0;
        want = null;
        continue;
      }
      if (line === 'name' || line === 'lag' || line === 'pending') want = line;
    }
    lag.values = values;
  } finally {
    lag.at = Date.now();
    lag.busy = false;
  }
}
setInterval(refreshLag, 2000).unref();
refreshLag();

async function status() {
  const [intake, router, workers, dlq, provider] = await Promise.all([
    getJson(`${URLS.intake}/health`), getJson(`${URLS.router}/health`), getJson(`${URLS.workers}/health`),
    getJson(`${URLS.dlq}/health`), getJson(`${URLS.provider}/admin/sent`),
  ]);
  const up = (r) => r.status === 200;
  return {
    services: {
      'intake-api': up(intake),
      'preference-router': up(router),
      'channel-workers': up(workers),
      'dlq-audit': up(dlq),
      'fake-provider': up(provider),
      redis: intake.body ? intake.body.redis === 'up' : false,
    },
    provider: provider.body ? {
      total_calls: provider.body.total_calls,
      unique: provider.body.unique_deliveries,
      duplicates: provider.body.duplicates,
    } : null,
    outbox_pending: intake.body ? intake.body.outbox_pending : null,
    duplicate_suppressed: workers.body ? workers.body.stats.duplicate_suppressed : null,
    dlq_depth: dlq.body ? dlq.body.dlq_depth : null,
    lag: lag.values,
  };
}

// ---------- demot ----------
// Çdo veprim kthen { lines: [{ text, kind }], ... }. kind: ok | bad | info | code
const L = (text, kind = 'info') => ({ text, kind });
const state = { demo1: null, contractBroken: false, originalEvents: null };

const actions = {
  // Demo 1 · i njëjti mesazh dy herë → një efekt
  async 'demo1-send'() {
    await postJson(`${URLS.provider}/admin/reset`);
    const key = newKey('video');
    const r = await sendNotification(key, 1);
    if (r.status !== 202) return { lines: [L(`Dështoi: HTTP ${r.status} ${JSON.stringify(r.body)}`, 'bad')] };
    state.demo1 = { key, id: r.body.notification_id };
    return {
      lines: [
        L(`POST /v1/notifications  ·  Idempotency-Key: ${key}`, 'code'),
        L(`HTTP 202 Accepted — notification_id ${r.body.notification_id}`, 'ok'),
      ],
      key, id: r.body.notification_id,
    };
  },

  async 'demo1-again'() {
    if (!state.demo1) return { lines: [L('Shtyp së pari hapin 1.', 'bad')] };
    const r = await sendNotification(state.demo1.key, 1);
    const q = `select count(*) from notification_requests r join idempotency_keys k using (notification_id) where k.key = '${state.demo1.key}'`;
    const rows = await compose(['exec', '-T', 'postgres', 'psql', '-U', 'intake', '-d', 'intake', '-tAc', q]);
    const same = r.body && r.body.notification_id === state.demo1.id;
    return {
      lines: [
        L(`POST përsëri me të njëjtin Idempotency-Key: ${state.demo1.key}`, 'code'),
        L(`HTTP ${r.status} — ${same ? 'i njëjti notification_id' : 'ID tjetër!'} ${r.body && r.body.notification_id}`, r.status === 200 && same ? 'ok' : 'bad'),
        L(`Rreshta në bazën e intake-api për këtë çelës: ${rows.ok ? rows.out.trim() : '? (' + rows.err.trim() + ')'}`, rows.out.trim() === '1' ? 'ok' : 'bad'),
      ],
      rows: rows.out.trim(),
    };
  },

  async 'demo1-redeliver'() {
    if (!state.demo1) return { lines: [L('Shtyp së pari hapin 1.', 'bad')] };
    const id = `${state.demo1.id}:email`;
    // prit derisa email-i i parë të jetë dërguar
    for (let i = 0; i < 20; i++) {
      const s = await providerStats();
      if (s && s.by_delivery[id]) break;
      await sleep(500);
    }
    const before = (await providerStats()).by_delivery[id] || 0;
    const supBefore = (await getJson(`${URLS.workers}/health`)).body?.stats.duplicate_suppressed ?? 0;
    const script = fs.readFileSync(path.join(ROOT, 'chaos', 'redeliver.js'), 'utf8');
    const inj = await compose(['exec', '-T', '-e', 'LAST=1', '-e', 'TIMES=2', 'channel-workers', 'node', '-'], { input: script });
    await sleep(4000);
    const after = (await providerStats()).by_delivery[id] || 0;
    const supAfter = (await getJson(`${URLS.workers}/health`)).body?.stats.duplicate_suppressed ?? 0;
    return {
      lines: [
        L(`Ofruesi para: ${before} thirrje për ${id}`),
        L(inj.ok ? `E njëjta ngjarje delivery.email u fut 2 herë në Redis ${inj.out.trim()}` : `Injektimi dështoi: ${inj.err.trim()}`, inj.ok ? 'code' : 'bad'),
        L(`Ofruesi pas: ${after} thirrje për ${id}`, after === before ? 'ok' : 'bad'),
        L(`Libri i dërgimeve i ndaloi: ${supAfter - supBefore} dublikata (duplicate_suppressed)`, supAfter - supBefore >= 2 ? 'ok' : 'info'),
      ],
      before, after,
    };
  },

  async 'demo1-audit'() {
    if (!state.demo1) return { lines: [L('Shtyp së pari hapin 1.', 'bad')] };
    const r = await getJson(`${URLS.dlq}/v1/audit/notifications/${state.demo1.id}`);
    if (r.status !== 200) return { lines: [L(`Auditimi: HTTP ${r.status}`, 'bad')] };
    return {
      lines: [L(`GET :8084/v1/audit/notifications/${state.demo1.id}`, 'code'),
        ...r.body.events.map((e) => L(`${e.state.padEnd(9)} ${e.delivery_id || ''} ${e.detail || ''}`, e.state === 'DEAD' ? 'bad' : 'ok'))],
    };
  },

  // Demo 2 · konsumuesi poshtë → asgjë nuk humbet
  async 'demo2-stop'() {
    await postJson(`${URLS.provider}/admin/reset`);
    const r = await compose(['stop', 'channel-workers']);
    return { lines: [L('docker compose stop channel-workers', 'code'), L(r.ok ? 'channel-workers u ndal' : r.err.trim(), r.ok ? 'ok' : 'bad')] };
  },

  async 'demo2-send'() {
    const codes = [];
    for (let i = 1; i <= 10; i++) codes.push((await sendNotification(newKey('down'), i)).status);
    await sleep(3000);
    await refreshLag();
    const s = await providerStats();
    return {
      lines: [
        L('10 × POST /v1/notifications', 'code'),
        L(`Përgjigjet: ${codes.join(' ')}`, codes.every((c) => c === 202) ? 'ok' : 'bad'),
        L(`Te ofruesi: ${s ? s.unique_deliveries : '?'} dërgime (konsumuesi është poshtë)`),
        L(`Në pritje në Redis: email ${lag.values?.['delivery.email']?.lag ?? '?'}, push ${lag.values?.['delivery.push']?.lag ?? '?'}`, 'info'),
      ],
    };
  },

  async 'demo2-start'() {
    const r = await compose(['start', 'channel-workers']);
    let s;
    for (let i = 0; i < 40; i++) {
      s = await providerStats();
      if (s && s.unique_deliveries >= 20) break;
      await sleep(1000);
    }
    await refreshLag();
    return {
      lines: [
        L('docker compose start channel-workers', 'code'),
        L(r.ok ? 'channel-workers u rinis' : r.err.trim(), r.ok ? 'ok' : 'bad'),
        L(`Te ofruesi: ${s.unique_deliveries} dërgime unike (pritej 20), dyfishime ${s.duplicates}`, s.unique_deliveries === 20 && s.duplicates === 0 ? 'ok' : 'bad'),
        L(`Në pritje në Redis: email ${lag.values?.['delivery.email']?.lag ?? '?'}, push ${lag.values?.['delivery.push']?.lag ?? '?'}`, 'ok'),
      ],
    };
  },

  // Demo 3 · contract test-i dështon kur prishet kontrata
  async 'demo3-test'() {
    const r = await run(process.execPath, ['--test', '--test-reporter=spec', 'tests/contract/*.test.js'], { timeout: 60000 });
    const lines = (r.out + r.err).split(/\r?\n/)
      .filter((l) => /^(✔|✖) /.test(l) || /^ℹ (pass|fail) /.test(l) || /recipient_id: required$/.test(l.trim()))
      .filter((l, i, a) => a.indexOf(l) === i)
      .map((l) => L(l.replace(/ \([\d.]+ms\)$/, ''), l.startsWith('✖') || /fail [1-9]/.test(l) || l.includes('required') ? 'bad' : 'ok'));
    return { lines: [L('node --test tests/contract/*.test.js', 'code'), ...lines], passed: r.ok };
  },

  async 'demo3-break'() {
    if (state.contractBroken) return { lines: [L('Kontrata është tashmë e prishur.', 'info')] };
    const src = fs.readFileSync(EVENTS_FILE, 'utf8');
    if (!src.includes('recipient_id: n.recipient_id')) return { lines: [L('Nuk gjeta rreshtin recipient_id te events.js', 'bad')] };
    state.originalEvents = src;
    fs.writeFileSync(EVENTS_FILE, src.replace('recipient_id: n.recipient_id', 'recipientId: n.recipient_id'));
    state.contractBroken = true;
    return {
      lines: [
        L('services/intake-api/events.js (prodhuesi i notifications.accepted)', 'code'),
        L('-    recipient_id: n.recipient_id,', 'ok'),
        L('+    recipientId: n.recipient_id,', 'bad'),
        L('Konsumuesi (preference-router) pret "recipient_id" sipas contracts/events/notifications.accepted.v1.schema.json'),
      ],
    };
  },

  async 'demo3-restore'() {
    restoreContract();
    return { lines: [L('services/intake-api/events.js u rikthye', 'ok')] };
  },

  // Demo 4 · broker-i poshtë → outbox
  async 'demo4-stop'() {
    await postJson(`${URLS.provider}/admin/reset`);
    const r = await compose(['stop', 'redis']);
    return { lines: [L('docker compose stop redis', 'code'), L(r.ok ? 'Redis (broker-i) u ndal' : r.err.trim(), r.ok ? 'ok' : 'bad')] };
  },

  async 'demo4-send'() {
    const codes = [];
    for (let i = 1; i <= 5; i++) codes.push((await sendNotification(newKey('outbox'), i)).status);
    await sleep(2000);
    const h = await getJson(`${URLS.intake}/health`);
    const rows = await compose(['exec', '-T', 'postgres', 'psql', '-U', 'intake', '-d', 'intake', '-tAc',
      "select topic || ': ' || count(*) from outbox where published_at is null group by topic order by topic"]);
    return {
      lines: [
        L('5 × POST /v1/notifications', 'code'),
        L(`Përgjigjet: ${codes.join(' ')}`, codes.every((c) => c === 202) ? 'ok' : 'bad'),
        L(`Rreshta të papublikuar te outbox: ${h.body ? h.body.outbox_pending : '?'}`, 'info'),
        ...rows.out.trim().split(/\r?\n/).filter(Boolean).map((l) => L(`   ${l}`, 'code')),
      ],
    };
  },

  async 'demo4-start'() {
    const r = await compose(['start', 'redis']);
    let pending = null;
    for (let i = 0; i < 30; i++) {
      pending = (await getJson(`${URLS.intake}/health`)).body?.outbox_pending;
      if (pending === 0) break;
      await sleep(1000);
    }
    let s;
    for (let i = 0; i < 20; i++) {
      s = await providerStats();
      if (s && s.unique_deliveries >= 10) break;
      await sleep(1000);
    }
    return {
      lines: [
        L('docker compose start redis', 'code'),
        L(r.ok ? 'Redis u rinis' : r.err.trim(), r.ok ? 'ok' : 'bad'),
        L(`Rreshta të papublikuar te outbox: ${pending}`, pending === 0 ? 'ok' : 'bad'),
        L(`Te ofruesi: ${s.unique_deliveries} dërgime unike (pritej 10), dyfishime ${s.duplicates}`, s.unique_deliveries === 10 && s.duplicates === 0 ? 'ok' : 'bad'),
      ],
    };
  },
};

function restoreContract() {
  if (state.contractBroken && state.originalEvents !== null) {
    fs.writeFileSync(EVENTS_FILE, state.originalEvents);
  }
  state.contractBroken = false;
  state.originalEvents = null;
}

// ---------- HTTP ----------
let running = false;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, body) => {
    const data = JSON.stringify(body);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(data);
  };

  if (await k8s.handle(req, res, url, json)) return undefined;
  if (await konsola.handle(req, res, url)) return undefined;

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    return json(200, { ...(await status()), contract_broken: state.contractBroken });
  }
  const m = url.pathname.match(/^\/api\/action\/([a-z0-9-]+)$/);
  if (req.method === 'POST' && m && actions[m[1]]) {
    if (running) return json(409, { lines: [L('Një veprim tjetër po punon, prit pak.', 'bad')] });
    running = true;
    try {
      return json(200, await actions[m[1]]());
    } catch (err) {
      return json(500, { lines: [L(`Gabim: ${err.message}`, 'bad')] });
    } finally {
      running = false;
    }
  }
  return json(404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Konsola: http://localhost:${PORT}/console (${konsola.TARGET})  ·  Paneli F2: http://localhost:${PORT}  ·  F3 Kubernetes: http://localhost:${PORT}/k8s  (Ctrl+C për ta ndalur)`);
});

// Kontrata rikthehet gjithmonë, edhe kur paneli ndalet me Ctrl+C
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { restoreContract(); process.exit(0); });
process.on('exit', restoreContract);

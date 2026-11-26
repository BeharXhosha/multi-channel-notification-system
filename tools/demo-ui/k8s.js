'use strict';
// Paneli F3 · Kubernetes: pod-et live, ngarkesa për sekondë dhe butonat për rolling update / readiness.
// Thërret kubectl (kontekstin aktual) dhe scripts/load.js, si skriptet scripts/rolling-update.sh dhe scripts/demo/f3-readiness.sh.

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const NS = process.env.NOTIF_NAMESPACE || 'notif';
const INTAKE_URL = process.env.NOTIF_K8S_URL || 'http://127.0.0.1:30081';
const APPS = ['intake-api', 'preference-router', 'channel-workers', 'dlq-audit'];

function kubectl(args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile('kubectl', ['-n', NS, ...args], { cwd: ROOT, timeout, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout), err: String(stderr).trim() || (err && err.message) || '' }));
  });
}

// ---------- gjendja ----------
const state = {
  pods: [], deployments: [], endpoints: [], kubectlError: null,
  load: null,            // { running, rps, duration, timeline: [...], summary }
  events: [],            // [{ ts, text, kind }]
  busy: false,
};

function event(text, kind = 'info') {
  state.events.push({ ts: new Date().toISOString(), text, kind });
  if (state.events.length > 60) state.events.shift();
}

function age(ts) {
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  return s < 120 ? `${s}s` : `${Math.round(s / 60)}m`;
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const [pods, deps, eps] = await Promise.all([
      kubectl(['get', 'pods', '-l', 'app.kubernetes.io/part-of=notif', '-o', 'json'], 8000),
      kubectl(['get', 'deployments', '-l', 'app.kubernetes.io/part-of=notif', '-o', 'json'], 8000),
      kubectl(['get', 'endpointslices', '-l', 'kubernetes.io/service-name=intake-api', '-o', 'json'], 8000),
    ]);
    if (!pods.ok) { state.kubectlError = pods.err; return; }
    state.kubectlError = null;
    state.pods = JSON.parse(pods.out).items.map((p) => {
      const c = (p.status.containerStatuses || [])[0] || {};
      const waiting = c.state && c.state.waiting && c.state.waiting.reason;
      return {
        name: p.metadata.name,
        app: p.metadata.labels['app.kubernetes.io/name'],
        ready: !!c.ready,
        restarts: c.restartCount || 0,
        status: p.metadata.deletionTimestamp ? 'Terminating' : (waiting || p.status.phase),
        image: (p.spec.containers[0].image || '').split('/').pop(),
        release: ((p.spec.containers[0].env || []).find((e) => e.name === 'RELEASE') || {}).value || null,
        age: age(p.metadata.creationTimestamp),
        created: p.metadata.creationTimestamp,
      };
    }).sort((a, b) => a.app.localeCompare(b.app) || a.created.localeCompare(b.created));
    if (deps.ok) {
      state.deployments = JSON.parse(deps.out).items.map((d) => {
        const c = d.spec.template.spec.containers[0];
        return {
          name: d.metadata.name,
          image: c.image.split('/').pop(),
          desired: d.spec.replicas,
          ready: d.status.readyReplicas || 0,
          updated: d.status.updatedReplicas || 0,
          naive: !c.readinessProbe && !c.lifecycle,
        };
      });
    }
    if (eps.ok) {
      state.endpoints = JSON.parse(eps.out).items.flatMap((s) => (s.endpoints || []).map((e) => ({
        ip: e.addresses[0], ready: !!(e.conditions && e.conditions.ready),
        terminating: !!(e.conditions && e.conditions.terminating), pod: e.targetRef && e.targetRef.name,
      })));
    }
  } catch (err) {
    state.kubectlError = err.message;
  } finally {
    refreshing = false;
  }
}
// kubectl thirret vetëm kur faqja /k8s është e hapur (paneli F2 punon edhe pa kubectl)
let polling = false;
function ensurePolling() {
  if (polling) return;
  polling = true;
  setInterval(refresh, 1500).unref();
  refresh();
}

// ---------- ngarkesa (scripts/load.js) ----------
function startLoad(rps, duration) {
  if (state.load && state.load.running) return false;
  fs.mkdirSync(path.join(ROOT, '.tmp'), { recursive: true });
  const out = path.join(ROOT, '.tmp', 'panel-load.json');
  const load = { running: true, rps, duration, timeline: [], summary: null };
  state.load = load;
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'load.js'), '--url', INTAKE_URL,
    '--rps', String(rps), '--duration', String(duration), '--out', out], { cwd: ROOT, windowsHide: true });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = line.match(/t=\s*(\d+)s\s+dërguar=(\d+)\s+2xx=(\d+)\s+5xx=(\d+)\s+gabime-lidhjeje=(\d+)/);
      if (m) load.timeline.push({ t: +m[1], sent: +m[2], ok: +m[3], s5xx: +m[4], err: +m[5] });
    }
  });
  child.on('exit', () => {
    load.running = false;
    try { load.summary = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* s'ka rezultat */ }
    if (load.summary) {
      const s = load.summary;
      const failed = s.server_5xx + s.conn_errors + s.lost;
      event(`Ngarkesa mbaroi: ${s.sent} kërkesa · 2xx ${s.ok_2xx} · 5xx ${s.server_5xx} · gabime lidhjeje ${s.conn_errors + s.lost}`, failed ? 'bad' : 'ok');
    }
  });
  event(`Ngarkesa nisi: ${rps} kërkesa/s për ${duration} s te ${INTAKE_URL}`);
  return true;
}

async function rollout(targets) {
  const t0 = Date.now();
  for (const d of targets) {
    const r = await kubectl(['rollout', 'status', `deployment/${d}`, '--timeout=180s'], 200000);
    if (!r.ok) { event(`rollout ${d}: ${r.err}`, 'bad'); return; }
  }
  event(`Rollout përfundoi për ${Math.round((Date.now() - t0) / 1000)} s (${targets.join(', ')})`, 'ok');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- veprimet ----------
const actions = {
  async 'rolling-env'({ deployment = 'intake-api', rps = 100, duration = 60 }) {
    const targets = deployment === 'all' ? APPS : [deployment];
    if (!startLoad(rps, duration)) return 'Një ngarkesë po punon tashmë.';
    await sleep(5000);
    const rel = String(Math.floor(Date.now() / 1000));
    for (const d of targets) await kubectl(['set', 'env', `deployment/${d}`, `RELEASE=${rel}`]);
    event(`kubectl set env deployment/${targets.join(',')} RELEASE=${rel}`, 'code');
    rollout(targets);
    return null;
  },

  async 'rolling-image'({ deployment = 'intake-api', tag, rps = 100, duration = 60 }) {
    const targets = deployment === 'all' ? APPS : [deployment];
    const current = (state.deployments.find((d) => d.name === targets[0]) || {}).image || '';
    const next = tag || (current.endsWith(':0.3.1') ? '0.3.0' : '0.3.1');
    if (!startLoad(rps, duration)) return 'Një ngarkesë po punon tashmë.';
    await sleep(5000);
    for (const d of targets) await kubectl(['set', 'image', `deployment/${d}`, `${d}=notif/${d}:${next}`]);
    event(`kubectl set image deployment/${targets.join(',')} → notif/<shërbimi>:${next}`, 'code');
    rollout(targets);
    return null;
  },

  async 'load-only'({ rps = 100, duration = 30 }) {
    return startLoad(rps, duration) ? null : 'Një ngarkesë po punon tashmë.';
  },

  async 'pg-stop'() {
    const r = await kubectl(['scale', 'deployment/postgres', '--replicas=0']);
    event('kubectl scale deployment/postgres --replicas=0', 'code');
    event(r.ok ? 'Postgres u ndal: /ready → 503, pod-et bëhen 0/1, RESTARTS mbetet 0' : r.err, r.ok ? 'info' : 'bad');
    return null;
  },

  async 'pg-start'() {
    const r = await kubectl(['scale', 'deployment/postgres', '--replicas=1']);
    event('kubectl scale deployment/postgres --replicas=1', 'code');
    if (!r.ok) { event(r.err, 'bad'); return null; }
    kubectl(['rollout', 'status', 'deployment/postgres', '--timeout=120s'], 130000)
      .then(() => event('Postgres u rikthye: pod-et bëhen gati sërish', 'ok'));
    return null;
  },

  async 'naive-on'() {
    for (const d of ['intake-api']) {
      await kubectl(['patch', 'deployment', d, '--type=json', '-p', JSON.stringify([
        { op: 'remove', path: '/spec/template/spec/containers/0/readinessProbe' },
        { op: 'remove', path: '/spec/template/spec/containers/0/lifecycle' },
        { op: 'replace', path: '/spec/minReadySeconds', value: 0 }])]);
      await kubectl(['set', 'env', `deployment/${d}`, 'DRAIN_MS=0']);
    }
    event('intake-api: konfigurim NAIV (pa readinessProbe, pa preStop, pa drain) — vetëm për krahasim', 'bad');
    rollout(['intake-api']);
    return null;
  },

  async 'naive-off'() {
    await kubectl(['set', 'env', 'deployment/intake-api', 'DRAIN_MS-']);
    const r = await kubectl(['apply', '-f', path.join(ROOT, 'k8s', 'intake-api.yaml')]);
    event(r.ok ? 'intake-api: konfigurimi F3 u rikthye nga k8s/intake-api.yaml' : r.err, r.ok ? 'ok' : 'bad');
    rollout(['intake-api']);
    return null;
  },
};

async function handle(req, res, url, send) {
  if (req.method === 'GET' && (url.pathname === '/k8s' || url.pathname === '/k8s.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(path.join(__dirname, 'k8s.html')));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/k8s/state') {
    ensurePolling();
    send(200, {
      namespace: NS, url: INTAKE_URL, kubectl_error: state.kubectlError, pods: state.pods,
      deployments: state.deployments, endpoints: state.endpoints, load: state.load, events: state.events, busy: state.busy,
    });
    return true;
  }
  const m = url.pathname.match(/^\/api\/k8s\/action\/([a-z-]+)$/);
  if (req.method === 'POST' && m && actions[m[1]]) {
    if (state.busy) { send(409, { error: 'Një veprim tjetër po punon.' }); return true; }
    let body = '';
    for await (const c of req) body += c;
    let params = {};
    try { params = body ? JSON.parse(body) : {}; } catch { /* bosh */ }
    state.busy = true;
    try {
      const msg = await actions[m[1]](params);
      send(200, { ok: !msg, message: msg });
    } catch (err) {
      event(`Gabim: ${err.message}`, 'bad');
      send(500, { ok: false, message: err.message });
    } finally {
      state.busy = false;
    }
    return true;
  }
  return false;
}

module.exports = { handle };

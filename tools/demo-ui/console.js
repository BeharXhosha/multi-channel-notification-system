'use strict';
// Konsola (http://localhost:8099/console): sistemi i përdorur si nga një klient i vërtetë.
// Browser-i nuk mund t'i thërrasë shërbimet në porta të tjera (CORS), ndaj ky modul i përcjell thirrjet:
//   /api/svc/<shërbimi>/<rruga>  →  <URL e shërbimit>/<rruga>
// NOTIF_TARGET=k8s përdor NodePort-et e cluster-it kind (30081, 30084, 30090); përndryshe Docker Compose.

const fs = require('node:fs');
const path = require('node:path');

const TARGET = process.env.NOTIF_TARGET === 'k8s' ? 'k8s' : 'compose';
const SERVICES = TARGET === 'k8s'
  ? { intake: 'http://127.0.0.1:30081', dlq: 'http://127.0.0.1:30084', provider: 'http://127.0.0.1:30090' }
  : {
    intake: 'http://127.0.0.1:8081', router: 'http://127.0.0.1:8082', workers: 'http://127.0.0.1:8083',
    dlq: 'http://127.0.0.1:8084', provider: process.env.NOTIF_PROVIDER_URL || 'http://127.0.0.1:8090',
  };
const FORWARD_HEADERS = ['content-type', 'idempotency-key'];

async function proxy(req, res, name, rest, search) {
  const base = SERVICES[name];
  if (!base) {
    res.writeHead(501, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ title: 'Not available', detail: `${name} nuk arrihet në modalitetin ${TARGET}` }));
  }
  const headers = {};
  for (const h of FORWARD_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
  }
  try {
    const r = await fetch(`${base}/${rest}${search}`, { method: req.method, headers, body, signal: AbortSignal.timeout(5000) });
    const buf = Buffer.from(await r.arrayBuffer());
    const trace = r.headers.get('x-trace-id'); // F5: ID-ja e gjurmës (OpenTelemetry) kalon te shfletuesi
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store',
      ...(trace ? { 'x-trace-id': trace } : {}) });
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ title: 'Bad Gateway', detail: `${name} (${base}) nuk përgjigjet: ${err.message}` }));
  }
}

async function handle(req, res, url) {
  if (req.method === 'GET' && (url.pathname === '/console' || url.pathname === '/console.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(path.join(__dirname, 'console.html')));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/console/config') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ target: TARGET, services: Object.keys(SERVICES) }));
    return true;
  }
  const m = url.pathname.match(/^\/api\/svc\/([a-z]+)\/(.*)$/);
  if (m) {
    await proxy(req, res, m[1], m[2], url.search);
    return true;
  }
  return false;
}

module.exports = { handle, TARGET };

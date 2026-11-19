'use strict';
// fake-provider — ofrues i rremë email/SMS/push për teste dhe demo.
// Regjistron çdo thirrje sipas delivery_id, që të numërojmë dyfishimet te "marrësi" (SLO-2).
// Nuk është shërbim i sistemit (prandaj nuk është te services/): zëvendëson ofruesit e jashtëm.

const http = require('node:http');

const SERVICE = 'fake-provider';
const PORT = Number(process.env.PORT || 8090);
const startedAt = Date.now();

const sent = new Map(); // delivery_id -> { count, channel, first_at }
const failing = new Set((process.env.FAIL_CHANNELS || '').split(',').filter(Boolean));
let latencyMs = Number(process.env.LATENCY_MS || 0);
let totalCalls = 0;

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...fields }));
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); }
    });
  });
}

function stats() {
  let duplicates = 0;
  const by_delivery = {};
  for (const [id, v] of sent) {
    by_delivery[id] = v.count;
    if (v.count > 1) duplicates += v.count - 1;
  }
  return { total_calls: totalCalls, unique_deliveries: sent.size, duplicates, failing: [...failing], by_delivery };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, { status: 'ok', service: SERVICE, uptime_s: Math.round((Date.now() - startedAt) / 1000) });
  }

  // POST /v1/send/{channel}  { delivery_id, recipient_id, payload }
  if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'send' && parts[2]) {
    const channel = parts[2];
    const body = await readJson(req);
    if (!body || !body.delivery_id) return send(res, 400, { error: 'delivery_id required' });
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    if (failing.has(channel)) {
      log('send_failed', { channel, delivery_id: body.delivery_id });
      return send(res, 503, { error: `${channel} provider down` });
    }
    totalCalls++;
    const prev = sent.get(body.delivery_id);
    if (prev) {
      prev.count++;
      log('duplicate_received', { channel, delivery_id: body.delivery_id, count: prev.count });
    } else {
      sent.set(body.delivery_id, { count: 1, channel, first_at: new Date().toISOString() });
      log('sent', { channel, delivery_id: body.delivery_id });
    }
    return send(res, 200, { provider_ref: `fake-${body.delivery_id}` });
  }

  // GET /v1/messages/{delivery_id} — kërkim sipas referencës (ADR-002, rreshti SENDING i ngelur)
  if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'messages' && parts[2]) {
    const id = decodeURIComponent(parts[2]);
    const v = sent.get(id);
    return v ? send(res, 200, { provider_ref: `fake-${id}`, ...v }) : send(res, 404, { error: 'unknown' });
  }

  if (req.method === 'GET' && url.pathname === '/admin/sent') return send(res, 200, stats());

  if (req.method === 'POST' && url.pathname === '/admin/reset') {
    sent.clear();
    totalCalls = 0;
    return send(res, 200, stats());
  }

  // POST /admin/fail { channel, on } — simulon rënien e një ofruesi
  if (req.method === 'POST' && url.pathname === '/admin/fail') {
    const body = (await readJson(req)) || {};
    if (body.on) failing.add(body.channel); else failing.delete(body.channel);
    if (typeof body.latency_ms === 'number') latencyMs = body.latency_ms;
    log('fail_mode', { failing: [...failing], latency_ms: latencyMs });
    return send(res, 200, stats());
  }

  return send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => log('listening', { port: PORT }));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

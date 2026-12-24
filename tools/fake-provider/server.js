'use strict';
// fake-provider — ofrues i rremë email/SMS/push për teste dhe demo.
// Regjistron çdo thirrje sipas delivery_id, që të numërojmë dyfishimet te "marrësi" (SLO-2).
// Nuk është shërbim i sistemit (prandaj nuk është te services/): zëvendëson ofruesit e jashtëm.
// F5 (chaos): një kanal mund të "bjerë" në dy mënyra — `error` (503 menjëherë) ose `hang` (nuk përgjigjet
// për 30 s, si një ofrues që ngec). /metrics numëron çfarë pa "marrësi": dërgime, dyfishime, thirrje të dështuara.

const http = require('node:http');

const SERVICE = 'fake-provider';
const PORT = Number(process.env.PORT || 8090);
const startedAt = Date.now();

const sent = new Map(); // delivery_id -> { count, channel, first_at }
const failing = new Map((process.env.FAIL_CHANNELS || '').split(',').filter(Boolean).map((c) => [c, 'error'])); // kanal → error|hang
const HANG_MS = 30000;
let latencyMs = Number(process.env.LATENCY_MS || 0);
let totalCalls = 0;
const failedCalls = { email: 0, sms: 0, push: 0 };   // thirrje që ranë në një kanal "poshtë"
const okCalls = { email: 0, sms: 0, push: 0 };
let duplicatesTotal = 0;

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
  return {
    total_calls: totalCalls, unique_deliveries: sent.size, duplicates, failing: [...failing.keys()], failing_modes: Object.fromEntries(failing),
    failed_calls: failedCalls, ok_calls: okCalls, by_delivery,
  };
}

function metricsText() {
  const lines = [
    '# HELP fake_provider_calls_total Thirrjet te ofruesi i rremë sipas kanalit dhe rezultatit',
    '# TYPE fake_provider_calls_total counter',
  ];
  for (const c of Object.keys(okCalls)) {
    lines.push(`fake_provider_calls_total{channel="${c}",result="ok"} ${okCalls[c]}`);
    lines.push(`fake_provider_calls_total{channel="${c}",result="failed"} ${failedCalls[c]}`);
  }
  lines.push('# HELP provider_duplicates_received_total Mesazhe që marrësi i mori më shumë se një herë (SLO-2: duhet 0)',
    '# TYPE provider_duplicates_received_total counter', `provider_duplicates_received_total ${duplicatesTotal}`,
    '# HELP fake_provider_channel_down 1 kur kanali është "poshtë" (chaos)', '# TYPE fake_provider_channel_down gauge');
  for (const c of Object.keys(okCalls)) lines.push(`fake_provider_channel_down{channel="${c}"} ${failing.has(c) ? 1 : 0}`);
  return `${lines.join('\n')}\n`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/metrics') {
    const body = metricsText();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    return res.end(body);
  }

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
      if (channel in failedCalls) failedCalls[channel]++;
      const mode = failing.get(channel);
      log('send_failed', { channel, delivery_id: body.delivery_id, mode });
      if (mode === 'hang') await new Promise((r) => setTimeout(r, HANG_MS)); // thirrësi duhet ta presë me timeout
      if (res.destroyed) return undefined;
      return send(res, 503, { error: `${channel} provider down` });
    }
    totalCalls++;
    if (channel in okCalls) okCalls[channel]++;
    const prev = sent.get(body.delivery_id);
    if (prev) {
      prev.count++;
      duplicatesTotal++;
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
    for (const c of Object.keys(okCalls)) { okCalls[c] = 0; failedCalls[c] = 0; }
    return send(res, 200, stats());
  }

  // POST /admin/fail { channel, on, mode: "error" | "hang" } — simulon rënien e një ofruesi
  if (req.method === 'POST' && url.pathname === '/admin/fail') {
    const body = (await readJson(req)) || {};
    if (body.on) failing.set(body.channel, body.mode === 'hang' ? 'hang' : 'error'); else failing.delete(body.channel);
    if (typeof body.latency_ms === 'number') latencyMs = body.latency_ms;
    log('fail_mode', { failing: Object.fromEntries(failing), latency_ms: latencyMs });
    return send(res, 200, stats());
  }

  return send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => log('listening', { port: PORT }));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

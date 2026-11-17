'use strict';
// channel-workers — punëtorët e kanaleve (email/SMS/push), retry, circuit breaker, rate limit
// SKELET F1: /health funksional; endpoints të tjerë kthen 501. F2: delivery_ledger, breaker, Redis Streams (ADR-002, ADR-003).

const http = require('node:http');

const SERVICE = 'channel-workers';
const VERSION = '0.1.0';
const PORT = Number(process.env.PORT || 8083);
const startedAt = Date.now();

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...fields }));
}

function send(res, status, body, type = 'application/json') {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function problem(res, status, title, detail) {
  send(res, status, { type: 'about:blank', title, status, detail }, 'application/problem+json');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok',
      service: SERVICE,
      version: VERSION,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  const known =
    url.pathname === '/v1/providers/status' ||
    /^\/v1\/delivery-ledger\/[^/]+$/.test(url.pathname);

  if (known) {
    return problem(res, 501, 'Not Implemented', 'Skeleton F1 — implementation in F2');
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
});

server.listen(PORT, () => log('listening', { port: PORT }));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}

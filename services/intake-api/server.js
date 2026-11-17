'use strict';
// intake-api — pranon kërkesat, idempotencë, outbox
// SKELET F1: idempotenca mbahet në memorie. F2: Postgres (notification_requests + idempotency_keys + outbox).

const http = require('node:http');
const crypto = require('node:crypto');

const SERVICE = 'intake-api';
const VERSION = '0.1.0';
const PORT = Number(process.env.PORT || 8081);
const MAX_BODY = 64 * 1024;
const startedAt = Date.now();

const idempotencyStore = new Map(); // key -> { hash, response }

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve({ raw, json: JSON.parse(raw || 'null') });
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok',
      service: SERVICE,
      version: VERSION,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  if (req.method === 'POST' && url.pathname === '/v1/notifications') {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      return problem(res, 400, 'Bad Request', 'Idempotency-Key header required (8–128 chars)');
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return problem(res, err.status || 400, 'Bad Request', err.message);
    }

    const n = body.json;
    if (!n || !n.app_id || !n.recipient_id || !n.type || !n.payload || !n.payload.body) {
      return problem(res, 400, 'Bad Request', 'app_id, recipient_id, type and payload.body are required');
    }

    const hash = crypto.createHash('sha256').update(body.raw).digest('hex');
    const prev = idempotencyStore.get(key);

    if (prev) {
      if (prev.hash !== hash) {
        return problem(res, 409, 'Conflict', 'Idempotency-Key already used with a different body');
      }
      log('idempotent_replay', { notification_id: prev.response.notification_id });
      return send(res, 200, prev.response);
    }

    const response = {
      notification_id: crypto.randomUUID(),
      status: 'ACCEPTED',
      accepted_at: new Date().toISOString(),
    };
    idempotencyStore.set(key, { hash, response });
    log('accepted', { notification_id: response.notification_id, app_id: n.app_id, type: n.type });
    return send(res, 202, response);
  }

  return problem(res, 404, 'Not Found', `${req.method} ${url.pathname}`);
});

server.listen(PORT, () => log('listening', { port: PORT }));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}

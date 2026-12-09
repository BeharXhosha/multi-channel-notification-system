'use strict';
// Kontrata e ofruesit (ADR-010): real-provider ka të njëjtin API si fake-provider, që channel-workers të mos ndryshojë.
// Niset real-provider me një "ntfy" imitim lokal (pa internet) dhe provohen:
// dërgimi real, idempotenca sipas delivery_id, marrësi pa kontakt (simulim), /v1/messages, gabimet 4xx/5xx,
// dhe që kontaktet nuk shfaqen kurrë në log.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildMessage, encodeHeader } = require('../../tools/real-provider/smtp');

const root = path.join(__dirname, '..', '..');
const PORT = 18091;
const NTFY_PORT = 18092;
let ntfyCalls = [];
let ntfyStatus = 200;
let mock;
let provider;
let logs = '';

const post = (p, body) => fetch(`http://127.0.0.1:${PORT}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

test.before(async () => {
  mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { ntfyCalls.push({ url: req.url, body: b }); res.writeHead(ntfyStatus); res.end('{"id":"n-1"}'); });
  }).listen(NTFY_PORT);
  provider = spawn(process.execPath, [path.join(root, 'tools', 'real-provider', 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT), NTFY_SERVER: `http://127.0.0.1:${NTFY_PORT}`,
      SMTP_USER: '', SMTP_PASS: '', TELEGRAM_BOT_TOKEN: '', TWILIO_ACCOUNT_SID: '',
      CONTACTS: JSON.stringify({ behar: { ntfy_topic: 'tema-sekrete', email: 'behar@shembull.com', phone: '+38344000000' } }),
    },
  });
  provider.stdout.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return; } catch { /* ende po niset */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('real-provider nuk u nis');
});

test.after(() => { provider.kill(); mock.close(); });

test('push real: dërgohet te ntfy dhe kthen provider_ref', async () => {
  const r = await post('/v1/send/push', { delivery_id: 'n1:push', recipient_id: 'behar', payload: { body: 'Kodi është 482913' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'real');
  assert.equal(r.body.provider_ref, 'ntfy:n-1');
  assert.equal(ntfyCalls.length, 1);
  assert.equal(ntfyCalls[0].url, '/tema-sekrete');
  assert.equal(ntfyCalls[0].body, 'Kodi është 482913');
});

test('i njëjti delivery_id dy herë → një mesazh te marrësi, e njëjta provider_ref', async () => {
  const r = await post('/v1/send/push', { delivery_id: 'n1:push', recipient_id: 'behar', payload: { body: 'Kodi është 482913' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.provider_ref, 'ntfy:n-1');
  assert.equal(r.body.duplicate, true);
  assert.equal(ntfyCalls.length, 1, 'nuk duhet të dërgohet sërish');
});

test('marrës pa kontakt dhe email pa Gmail → simulim (si fake-provider)', async () => {
  const a = await post('/v1/send/push', { delivery_id: 'n2:push', recipient_id: 'ana', payload: { body: 'x' } });
  const b = await post('/v1/send/email', { delivery_id: 'n3:email', recipient_id: 'behar', payload: { body: 'x' } });
  const c = await post('/v1/send/sms', { delivery_id: 'n3:sms', recipient_id: 'behar', payload: { body: 'x' } });
  for (const r of [a, b, c]) { assert.equal(r.status, 200); assert.equal(r.body.mode, 'simulated'); }
});

test('GET /v1/messages/{delivery_id} njeh dërgimin (rreshti SENDING i ngelur, ADR-002)', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages/n1%3Apush`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).provider_ref, 'ntfy:n-1');
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/v1/messages/nuk-ekziston`)).status, 404);
});

test('ntfy 500 → 503 (channel-workers riprovon); 400 → 400 (pa riprovim, DLQ)', async () => {
  ntfyStatus = 500;
  const a = await post('/v1/send/push', { delivery_id: 'n4:push', recipient_id: 'behar', payload: { body: 'x' } });
  assert.equal(a.status, 503);
  ntfyStatus = 400;
  const b = await post('/v1/send/push', { delivery_id: 'n5:push', recipient_id: 'behar', payload: { body: 'x' } });
  assert.equal(b.status, 400);
  ntfyStatus = 200;
  const c = await post('/v1/send/push', { delivery_id: 'n4:push', recipient_id: 'behar', payload: { body: 'x' } });
  assert.equal(c.status, 200, 'pas dështimit, riprovimi dërgon');
});

test('kontaktet dhe tema ntfy nuk shkruhen në log', () => {
  assert.ok(logs.includes('"event":"sent"'));
  for (const secret of ['tema-sekrete', 'behar@shembull.com', '+38344000000']) assert.ok(!logs.includes(secret), `${secret} në log`);
});

test('email: subjekti dhe teksti shqip kodohen saktë (UTF-8)', () => {
  assert.equal(encodeHeader('Hello'), 'Hello');
  const subj = encodeHeader('Hyrje në llogari');
  assert.equal(Buffer.from(subj.slice(10, -2), 'base64').toString(), 'Hyrje në llogari');
  const msg = buildMessage({ from: 'a@b.c', to: 'd@e.f', subject: 'Ç', text: 'Kodi është 1' });
  const body = msg.split('\r\n\r\n')[1].replace(/\s/g, '');
  assert.equal(Buffer.from(body, 'base64').toString(), 'Kodi është 1');
  assert.match(msg, /Content-Type: text\/plain; charset=utf-8/);
});

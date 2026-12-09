'use strict';
// real-provider — ofruesi i VËRTETË për email, SMS dhe push (ADR-010). Ka të njëjtin API si fake-provider,
// kështu që channel-workers nuk ndryshon: vetëm PROVIDER_URL tregon këtu (compose.real.yaml).
//
//   email → SMTP (Gmail me "App Password")
//   push  → ntfy (aplikacioni ntfy në telefon, falas)
//   sms   → Twilio (SMS i vërtetë) dhe/ose Telegram (bot) — sipas SMS_VIA
//
// Marrësit me kontakt te contacts.json marrin mesazhe të vërteta; të tjerët simulohen (si fake-provider),
// që demot me "ana", "bora"… të punojnë njësoj. Kontaktet dhe çelësat nuk shkruhen kurrë në log.

const http = require('node:http');
const fs = require('node:fs');
const { sendMail } = require('./smtp');

const SERVICE = 'real-provider';
const PORT = Number(process.env.PORT || 8091);
const startedAt = Date.now();

const env = (k, d = '') => (process.env[k] || d).trim();
const CFG = {
  smtp: {
    host: env('SMTP_HOST', 'smtp.gmail.com'), port: Number(env('SMTP_PORT', '465')),
    user: env('SMTP_USER'), pass: env('SMTP_PASS').replace(/\s+/g, ''),   // App Password vjen shpesh me hapësira
    from: env('EMAIL_FROM') || env('SMTP_USER'), fromName: env('EMAIL_FROM_NAME', 'Njoftimet multi-kanal'),
  },
  ntfy: { server: env('NTFY_SERVER', 'https://ntfy.sh').replace(/\/$/, ''), token: env('NTFY_TOKEN') },
  twilio: {
    sid: env('TWILIO_ACCOUNT_SID'), token: env('TWILIO_AUTH_TOKEN'),
    from: env('TWILIO_FROM'), messagingService: env('TWILIO_MESSAGING_SERVICE_SID'),
    api: env('TWILIO_API', 'https://api.twilio.com').replace(/\/$/, ''),
  },
  telegram: { token: env('TELEGRAM_BOT_TOKEN'), api: env('TELEGRAM_API', 'https://api.telegram.org').replace(/\/$/, '') },
};
const configured = {
  email: !!(CFG.smtp.user && CFG.smtp.pass),
  push: true, // ntfy nuk kërkon llogari; mjafton ntfy_topic te kontakti
  twilio: !!(CFG.twilio.sid && CFG.twilio.token && (CFG.twilio.from || CFG.twilio.messagingService)),
  telegram: !!CFG.telegram.token,
};
// SMS_VIA=twilio | telegram | twilio,telegram — përndryshe të gjitha ato që janë konfiguruar
const SMS_VIA = (env('SMS_VIA') || ['twilio', 'telegram'].filter((v) => configured[v]).join(','))
  .split(',').map((s) => s.trim()).filter(Boolean);

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: SERVICE, event, ...fields }));
}

// ---------- kontaktet ----------
function loadContacts() {
  try {
    if (process.env.CONTACTS) return JSON.parse(process.env.CONTACTS);
    const file = env('CONTACTS_FILE', `${__dirname}/contacts.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  } catch (err) {
    log('contacts_invalid', { error: err.message });
    return {};
  }
}
let contacts = loadContacts();

// ---------- dërguesit ----------
class ProviderError extends Error {
  constructor(message, permanent) { super(message); this.permanent = permanent; } // permanent → 4xx (pa riprovim)
}

async function httpCall(url, opts, what) {
  let res;
  try {
    res = await fetch(url, { ...opts, signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new ProviderError(`${what}: ${err.name === 'TimeoutError' ? 'timeout' : err.message}`, false);
  }
  const text = await res.text();
  if (res.ok) return text;
  // 4xx: numër/chat i gabuar, çelës i gabuar → s'ka kuptim të riprovohet; 429 dhe 5xx: provo sërish
  throw new ProviderError(`${what}: HTTP ${res.status} ${text.slice(0, 160)}`, res.status >= 400 && res.status < 500 && res.status !== 429);
}

function messageText(payload) {
  return String((payload && (payload.body || payload.text)) || '(mesazh bosh)');
}

const senders = {
  async email(contact, payload, d) {
    if (!configured.email) return null; // pa Gmail të konfiguruar → simulim
    const subject = (payload && (payload.subject || payload.title)) || 'Njoftim i ri';
    try {
      const r = await sendMail({
        ...CFG.smtp, to: contact.email, subject, messageId: d.delivery_id.replace(/[^a-zA-Z0-9.-]/g, '-'),
        text: `${messageText(payload)}\n\n—\nDërguar nga sistemi "Njoftimet multi-kanal" (ID: ${d.delivery_id})`,
      });
      return `smtp:${r.response.slice(0, 40)}`;
    } catch (err) {
      // 5xx e SMTP-së (p.sh. 535 fjalëkalim i gabuar, 550 adresë e panjohur) → e përhershme
      throw new ProviderError(`email: ${err.message}`, err.smtpCode >= 500);
    }
  },

  async push(contact, payload) {
    const headers = { Title: 'Njoftim i ri', Tags: 'bell', 'Content-Type': 'text/plain; charset=utf-8' };
    if (payload && payload.title) headers.Title = String(payload.title);
    if (CFG.ntfy.token) headers.Authorization = `Bearer ${CFG.ntfy.token}`;
    // Header-at HTTP duhet të jenë ASCII: ntfy pranon titullin e koduar si RFC 2047
    if (!/^[\x20-\x7e]*$/.test(headers.Title)) headers.Title = `=?UTF-8?B?${Buffer.from(headers.Title).toString('base64')}?=`;
    const body = await httpCall(`${CFG.ntfy.server}/${encodeURIComponent(contact.ntfy_topic)}`,
      { method: 'POST', headers, body: messageText(payload) }, 'push (ntfy)');
    try { return `ntfy:${JSON.parse(body).id}`; } catch { return 'ntfy'; }
  },

  async sms(contact, payload) {
    const via = SMS_VIA.filter((v) => (v === 'twilio' ? contact.phone : contact.telegram_chat_id) && configured[v]);
    if (!via.length) return null; // asnjë rrugë reale për këtë marrës → simulim
    const refs = [];
    for (const v of via) refs.push(await smsVia[v](contact, payload));
    return refs.join(',');
  },
};

const smsVia = {
  async twilio(contact, payload) {
    const form = new URLSearchParams({ To: contact.phone, Body: messageText(payload) });
    if (CFG.twilio.messagingService) form.set('MessagingServiceSid', CFG.twilio.messagingService);
    else form.set('From', CFG.twilio.from);
    const body = await httpCall(`${CFG.twilio.api}/2010-04-01/Accounts/${CFG.twilio.sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${CFG.twilio.sid}:${CFG.twilio.token}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    }, 'sms (Twilio)');
    try { return `twilio:${JSON.parse(body).sid}`; } catch { return 'twilio'; }
  },

  async telegram(contact, payload) {
    const body = await httpCall(`${CFG.telegram.api}/bot${CFG.telegram.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: contact.telegram_chat_id, text: `📩 ${messageText(payload)}` }),
    }, 'sms (Telegram)');
    try { return `telegram:${JSON.parse(body).result.message_id}`; } catch { return 'telegram'; }
  },
};

const CONTACT_FIELD = { email: 'email', push: 'ntfy_topic', sms: null };

// ---------- dërgimi, me idempotencë sipas delivery_id ----------
// Nëse channel-workers riprovon (p.sh. timeout) ndërsa dërgimi i parë është ende në rrugë, nuk dërgohet dy herë:
// thirrja e dytë pret të njëjtin rezultat. Pas suksesit, çdo thirrje e re merr të njëjtën provider_ref.
const deliveries = new Map(); // delivery_id -> { channel, mode, ref, promise, calls, first_at }
const failing = new Set();
const counters = { calls: 0, real: 0, simulated: 0, errors: 0 };

async function deliver(channel, d) {
  const contact = contacts[d.recipient_id] || {};
  const field = CONTACT_FIELD[channel];
  if (field && !contact[field]) return { mode: 'simulated', ref: `sim-${d.delivery_id}` };
  const ref = await senders[channel](contact, d.payload || {}, d);
  if (ref === null) return { mode: 'simulated', ref: `sim-${d.delivery_id}` };
  return { mode: 'real', ref };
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
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); } });
  });
}

function stats() {
  const by_delivery = {};
  const by_mode = { real: 0, simulated: 0 };
  for (const [id, v] of deliveries) {
    if (!v.ref) continue;
    by_delivery[id] = 1;          // te marrësi arrin një herë, sado herë të thirret
    by_mode[v.mode]++;
  }
  return {
    total_calls: counters.calls, unique_deliveries: Object.keys(by_delivery).length, duplicates: 0,
    failing: [...failing], by_delivery, by_mode, errors: counters.errors,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok', service: SERVICE, uptime_s: Math.round((Date.now() - startedAt) / 1000),
      channels: { email: configured.email ? 'smtp' : 'simulated', push: 'ntfy', sms: SMS_VIA.length ? SMS_VIA.join('+') : 'simulated' },
      recipients_with_contacts: Object.keys(contacts),
    });
  }

  // POST /v1/send/{channel}  { delivery_id, recipient_id, payload }
  if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'send' && parts[2]) {
    const channel = parts[2];
    const d = await readJson(req);
    if (!d || !d.delivery_id || !senders[channel]) return send(res, 400, { error: 'delivery_id dhe kanal email|sms|push kërkohen' });
    counters.calls++;
    if (failing.has(channel)) return send(res, 503, { error: `${channel} provider down (simulim nga paneli)` });

    let entry = deliveries.get(d.delivery_id);
    if (entry && entry.ref) {
      entry.calls++;
      log('duplicate_ignored', { delivery_id: d.delivery_id, channel });
      return send(res, 200, { provider_ref: entry.ref, mode: entry.mode, duplicate: true });
    }
    if (!entry) {
      entry = { channel, calls: 0, first_at: new Date().toISOString(), promise: deliver(channel, d) };
      deliveries.set(d.delivery_id, entry);
    }
    entry.calls++;
    try {
      const r = await entry.promise;
      entry.ref = r.ref; entry.mode = r.mode;
      counters[r.mode]++;
      log('sent', { delivery_id: d.delivery_id, recipient_id: d.recipient_id, channel, mode: r.mode, via: r.ref.split(':')[0] });
      return send(res, 200, { provider_ref: r.ref, mode: r.mode });
    } catch (err) {
      deliveries.delete(d.delivery_id); // riprovimi i radhës provon sërish
      counters.errors++;
      log('send_failed', { delivery_id: d.delivery_id, channel, permanent: !!err.permanent, error: err.message });
      return send(res, err.permanent ? 400 : 503, { error: err.message });
    }
  }

  // GET /v1/messages/{delivery_id} — a e kemi dërguar? (rreshti SENDING i ngelur, ADR-002)
  if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'messages' && parts[2]) {
    const v = deliveries.get(decodeURIComponent(parts[2]));
    return v && v.ref ? send(res, 200, { provider_ref: v.ref, mode: v.mode, channel: v.channel }) : send(res, 404, { error: 'unknown' });
  }

  // ---------- admin (paneli dhe Konsola) ----------
  if (req.method === 'GET' && url.pathname === '/admin/sent') return send(res, 200, stats());
  if (req.method === 'POST' && url.pathname === '/admin/reset') { deliveries.clear(); return send(res, 200, stats()); }
  if (req.method === 'POST' && url.pathname === '/admin/fail') {
    const body = (await readJson(req)) || {};
    if (body.on) failing.add(body.channel); else failing.delete(body.channel);
    log('fail_mode', { failing: [...failing] });
    return send(res, 200, stats());
  }
  if (req.method === 'POST' && url.pathname === '/admin/reload-contacts') {
    contacts = loadContacts();
    return send(res, 200, { recipients_with_contacts: Object.keys(contacts) });
  }
  // Ndihmë për konfigurim: pasi i shkruani bot-it "/start" në Telegram, këtu shihet chat_id juaj
  if (req.method === 'GET' && url.pathname === '/admin/telegram-chats') {
    if (!configured.telegram) return send(res, 400, { error: 'TELEGRAM_BOT_TOKEN mungon te .env' });
    try {
      const body = JSON.parse(await httpCall(`${CFG.telegram.api}/bot${CFG.telegram.token}/getUpdates`, {}, 'telegram'));
      const chats = {};
      for (const u of body.result || []) {
        const c = (u.message || u.channel_post || {}).chat;
        if (c) chats[c.id] = { chat_id: String(c.id), name: [c.first_name, c.last_name, c.title].filter(Boolean).join(' ') };
      }
      return send(res, 200, { chats: Object.values(chats), hint: 'Vendose chat_id te contacts.json si "telegram_chat_id"' });
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  return send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => log('listening', {
  port: PORT,
  email: configured.email ? 'smtp' : 'simulated',
  sms_via: SMS_VIA.length ? SMS_VIA : ['simulated'],
  recipients_with_contacts: Object.keys(contacts).length,
}));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

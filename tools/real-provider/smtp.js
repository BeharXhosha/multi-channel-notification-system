'use strict';
// Klient minimal SMTP për email të vërtetë (p.sh. Gmail me "App Password"), pa varësi të jashtme (ADR-007, ADR-010).
// Lidhje me TLS të menjëhershëm (porta 465), AUTH LOGIN, një marrës, tekst UTF-8 (base64).
//
//   await sendMail({ host: 'smtp.gmail.com', port: 465, user, pass, from, to, subject, text })

const tls = require('node:tls');
const os = require('node:os');
const crypto = require('node:crypto');

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
// Subjekti me shkronja shqip (ë, ç): "encoded-word" sipas RFC 2047
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
// base64 me rreshta ≤ 76 karaktere (RFC 2045)
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');

function buildMessage({ from, fromName, to, subject, text, messageId }) {
  const fromHeader = fromName ? `${encodeHeader(fromName)} <${from}>` : from;
  return [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId || crypto.randomUUID()}@${(from.split('@')[1] || 'localhost')}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(text)),
  ].join('\r\n');
}

// Lexon përgjigjet SMTP: "250-..." vazhdon, "250 ..." mbaron. Çdo thirrje e next() kthen { code, text }.
function responseReader(socket) {
  let buf = '';
  let lines = [];
  const ready = [];
  let waiter = null;
  socket.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) {
        const res = { code: Number(line.slice(0, 3)), text: lines.map((l) => l.slice(4)).join(' ') };
        lines = [];
        if (waiter) { const w = waiter; waiter = null; w(res); } else ready.push(res);
      }
    }
  });
  return () => (ready.length ? Promise.resolve(ready.shift()) : new Promise((resolve) => { waiter = resolve; }));
}

async function sendMail({ host, port = 465, user, pass, from, fromName, to, subject, text, messageId, timeoutMs = 15000 }) {
  const socket = tls.connect({ host, port, servername: host });
  socket.setTimeout(timeoutMs);
  const failed = new Promise((_, reject) => {
    socket.once('error', reject);
    socket.once('timeout', () => { socket.destroy(); reject(new Error(`SMTP timeout after ${timeoutMs} ms`)); });
  });
  failed.catch(() => {}); // gabim pas dërgimit (p.sh. gjatë QUIT) nuk duhet ta rrëzojë procesin
  const next = responseReader(socket);
  const read = () => Promise.race([next(), failed]);
  const cmd = async (line, expect, hide) => {
    socket.write(`${line}\r\n`);
    const r = await read();
    if (!expect.includes(r.code)) {
      throw Object.assign(new Error(`SMTP ${hide ? hide : line.split(' ')[0]} → ${r.code} ${r.text}`.slice(0, 300)), { smtpCode: r.code });
    }
    return r;
  };

  try {
    const greet = await read();
    if (greet.code !== 220) throw new Error(`SMTP greeting ${greet.code} ${greet.text}`);
    await cmd(`EHLO ${os.hostname() || 'localhost'}`, [250]);
    await cmd('AUTH LOGIN', [334]);
    await cmd(b64(user), [334], 'AUTH user');
    await cmd(b64(pass), [235], 'AUTH password');   // fjalëkalimi nuk shfaqet kurrë në gabime ose log
    await cmd(`MAIL FROM:<${from}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);
    const body = buildMessage({ from, fromName, to, subject, text, messageId }).replace(/^\./gm, '..');
    const r = await cmd(`${body}\r\n.`, [250], 'DATA body');
    socket.write('QUIT\r\n');
    return { accepted: true, response: r.text.slice(0, 120) };
  } finally {
    socket.end();
  }
}

module.exports = { sendMail, buildMessage, encodeHeader };

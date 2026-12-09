'use strict';
// Nisja me një komandë: `npm start` (ose dy-klik te start.cmd në Windows).
// `npm run start:real` (ose start-real.cmd): email, SMS dhe push të vërtetë (compose.real.yaml, ADR-010).
// 1. kontrollon që Docker punon  2. docker compose up --build --wait  3. nis panelin  4. hap Konsolën në browser.
// Punon në PowerShell, Git Bash, macOS dhe Linux. Ndalja: Ctrl+C (paneli), pastaj `npm run stop` (sistemi).

const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REAL = process.argv.includes('--real');
const COMPOSE = REAL ? ['-f', 'compose.yaml', '-f', 'compose.real.yaml'] : [];
const URL_CONSOLE = 'http://localhost:8099/console';
const say = (s) => console.log(`\n\x1b[1m== ${s}\x1b[0m`);
const fail = (s) => { console.error(`\n\x1b[31m✗ ${s}\x1b[0m\n`); process.exit(1); };

// 1. Docker
say('Kontrolloj Docker-in');
const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
if (info.error) fail('Docker nuk u gjet. Instaloni Docker Desktop: https://docs.docker.com/desktop/');
// Në Windows, kur motori është i fikur, "docker info" mund të kthejë 0 me version bosh: kontrollo të dyja
if (info.status !== 0 || !info.stdout.trim()) {
  fail('Docker nuk punon. Hapni Docker Desktop, prisni derisa poshtë majtas të shkruajë "Engine running", pastaj provoni sërish.');
}
console.log(`   Docker ${info.stdout.trim()} ✓`);

// 1b. Mënyra reale: .env dhe contacts.json (krijohen nga shembujt herën e parë)
if (REAL) {
  say('Mënyra REALE: email, SMS dhe push të vërtetë');
  const created = [];
  for (const [file, example] of [['.env', '.env.example'], ['contacts.json', 'contacts.example.json']]) {
    if (!fs.existsSync(path.join(ROOT, file))) { fs.copyFileSync(path.join(ROOT, example), path.join(ROOT, file)); created.push(file); }
  }
  if (created.length) {
    fail(`U krijuan ${created.join(' dhe ')} nga shembujt. Plotësojini (udhëzimet: docs/kanalet-reale.md), pastaj: npm run start:real`);
  }
  let contacts;
  try { contacts = JSON.parse(fs.readFileSync(path.join(ROOT, 'contacts.json'), 'utf8')); } catch (err) {
    fail(`contacts.json nuk është JSON i vlefshëm (${err.message}). Krahasojeni me contacts.example.json: thonjëzat "…" dhe presjet.`);
  }
  if (JSON.stringify(contacts).includes('emri.juaj@gmail.com')) {
    fail('contacts.json ka ende vlerat e shembullit. Vendosni email-in, numrin dhe ntfy_topic tuaj (docs/kanalet-reale.md).');
  }
  console.log(`   Marrës me kontakte reale: ${Object.keys(contacts).join(', ')} ✓`);
  process.env.NOTIF_REAL_RECIPIENTS = Object.keys(contacts).join(' / ');
  process.env.NOTIF_PROVIDER_URL = 'http://127.0.0.1:8091';
}

// 2. Sistemi
say('Nis sistemin: docker compose up --build -d --wait (herën e parë 2–5 minuta)');
const up = spawnSync('docker', ['compose', ...COMPOSE, 'up', '--build', '-d', '--wait', '--remove-orphans'], { cwd: ROOT, stdio: 'inherit' });
if (up.status !== 0) fail('docker compose up dështoi. Lexoni gabimin më lart (porti i zënë? provoni: npm run stop, pastaj npm start).');
spawnSync('docker', ['compose', ...COMPOSE, 'ps', '--format', 'table {{.Service}}\t{{.Status}}'], { cwd: ROOT, stdio: 'inherit' });
if (REAL) {
  fetch('http://127.0.0.1:8091/health').then((r) => r.json()).then((h) => {
    console.log(`   Kanalet: email → ${h.channels.email}, sms → ${h.channels.sms}, push → ${h.channels.push}`);
  }).catch(() => {});
}

// 3. Paneli (në të njëjtin proces: Ctrl+C e ndal)
say('Nis panelin');
require(path.join(ROOT, 'tools', 'demo-ui', 'server.js'));

// 4. Browser-i
setTimeout(() => {
  const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', URL_CONSOLE]]
    : process.platform === 'darwin' ? ['open', [URL_CONSOLE]] : ['xdg-open', [URL_CONSOLE]];
  try { spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* s'ka browser */ }
  console.log(`
\x1b[32m✓ Gati.\x1b[0m Hapet vetë në browser (ose kopjojeni):${REAL ? `
   Në Konsolë vendosni si Marrës: ${process.env.NOTIF_REAL_RECIPIENTS}` : ''}
   Konsola (projekti real) ........ ${URL_CONSOLE}
   Paneli F2 (demot) .............. http://localhost:8099
   Paneli F3 (Kubernetes) ......... http://localhost:8099/k8s  (pas: bash scripts/deploy-kind.sh)

Ndalja: Ctrl+C këtu, pastaj  npm run stop
`);
}, 800);

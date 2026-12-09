'use strict';
// Nisja me një komandë: `npm start` (ose dy-klik te start.cmd në Windows).
// 1. kontrollon që Docker punon  2. docker compose up --build --wait  3. nis panelin  4. hap Konsolën në browser.
// Punon në PowerShell, Git Bash, macOS dhe Linux. Ndalja: Ctrl+C (paneli), pastaj `npm run stop` (sistemi).

const { spawnSync, spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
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

// 2. Sistemi
say('Nis sistemin: docker compose up --build -d --wait (herën e parë 2–5 minuta)');
const up = spawnSync('docker', ['compose', 'up', '--build', '-d', '--wait'], { cwd: ROOT, stdio: 'inherit' });
if (up.status !== 0) fail('docker compose up dështoi. Lexoni gabimin më lart (porti i zënë? provoni: npm run stop, pastaj npm start).');
spawnSync('docker', ['compose', 'ps', '--format', 'table {{.Service}}\t{{.Status}}'], { cwd: ROOT, stdio: 'inherit' });

// 3. Paneli (në të njëjtin proces: Ctrl+C e ndal)
say('Nis panelin');
require(path.join(ROOT, 'tools', 'demo-ui', 'server.js'));

// 4. Browser-i
setTimeout(() => {
  const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', URL_CONSOLE]]
    : process.platform === 'darwin' ? ['open', [URL_CONSOLE]] : ['xdg-open', [URL_CONSOLE]];
  try { spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* s'ka browser */ }
  console.log(`
\x1b[32m✓ Gati.\x1b[0m Hapet vetë në browser (ose kopjojeni):
   Konsola (projekti real) ........ ${URL_CONSOLE}
   Paneli F2 (demot) .............. http://localhost:8099
   Paneli F3 (Kubernetes) ......... http://localhost:8099/k8s  (pas: bash scripts/deploy-kind.sh)

Ndalja: Ctrl+C këtu, pastaj  npm run stop
`);
}, 800);

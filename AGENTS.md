# AGENTS.md — Rregullat për agjentin e kodimit

Ky skedar i thotë çdo agjenti kodimi (Claude Code, Copilot, etj.) si të punojë në këtë repo. Lexoje para se të ndryshosh ndonjë gjë.

## Konteksti

Shërbim njoftimesh multi-kanal (email, SMS, push). Katër shërbime të pavarura në `services/`, kontratat OpenAPI në `contracts/`, vendimet në `docs/adr/`. SLO-të janë në `docs/slo.md` dhe janë **kontrata jonë me veten**.

## Struktura (mos e ndrysho pa ADR)

```
services/<emri>/server.js    # një shërbim = një dosje, pa kod të përbashkët
services/<emri>/schema.sql   # tabelat që zotëron shërbimi (krijohen në nisje)
services/<emri>/lifecycle.js # /ready, /health, ndalja e butë (kopje identike në çdo shërbim, ADR-008)
services/<emri>/Dockerfile   # dy faza, versione të fiksuara, USER 10001 (ADR-008)
contracts/<emri>.openapi.yaml
contracts/events/<ngjarja>.vN.schema.json   # kontratat e ngjarjeve
tests/contract/*.test.js     # contract tests (node:test)
tools/fake-provider/         # ofrues i rremë, jo shërbim i sistemit
tools/real-provider/         # ofrues i vërtetë me të njëjtin API (SMTP, Twilio, Telegram, ntfy), compose.real.yaml (ADR-010)
tools/demo-ui/               # paneli i demove në browser (npm run demo, :8099), jo shërbim i sistemit
chaos/                       # injektim dështimesh (SLO-2); chaos/experiment.js = eksperimentet F5 me para/gjatë/pas
services/<emri>/tracing.js   # OpenTelemetry (kopje identike, ADR-011); kërkohet i pari në server.js
services/<emri>/metrics.js   # /metrics në format Prometheus (kopje identike, ADR-011)
observability/               # prometheus.yml, rules.yml (alarmet), grafana/ (datasources + paneli RED)
docs/chaos/<data>-<emri>.md  # raportet chaos: hipoteza, çfarë u prish, numrat para/pas
scripts/demo/                # demot për videon
infra/postgres/init.sql      # bazat dhe përdoruesit (ADR-005)
compose.yaml
k8s/<emri>.yaml              # Deployment + Service (+ PDB) për çdo shërbim, pa namespace dhe pa NodePort
deploy/kind/                 # kind-config.yaml dhe nodeports.yaml (hyrja nga laptopi: 30081, 30084, 30090)
scripts/deploy-kind.sh       # ngre cluster-in kind dhe vendos sistemin
scripts/rolling-update.sh, scripts/load.js   # matja e rolling update nën ngarkesë
scripts/smoke.sh, scripts/rollback-demo.sh   # smoke test pas deploy-it, kthimi mbrapsht i provuar (F4)
.github/workflows/ci.yml     # test → build+push ghcr.io → deploy në kind → smoke → rollback (ADR-009)
docs/adr/NNN-titulli.md
docs/journal/fN.md
kontrolli/check-fN.sh, kontrolli/_lib.sh   # nga lënda, mos i ndrysho
```

- Çdo shërbim zotëron të dhënat e veta. **Asnjë shërbim nuk lexon bazën e tjetrit**; komunikimi vetëm me API ose stream.
- Emri i shërbimit `services/<emri>` = emri i kontratës `contracts/<emri>.openapi.yaml`.

## Komandat

- `npm start` — kontrollon Docker-in, `docker compose up --build --wait`, nis panelin dhe hap Konsolën (`start.cmd` në Windows); `npm run stop` e ndal
- `npm run start:real` — si `npm start`, por me `real-provider` (kërkon `.env` dhe `contacts.json`, shih `docs/kanalet-reale.md`)
- `docker compose up --build -d --wait` — nis broker-in, Postgres, ofruesin e rremë dhe të katër shërbimet
- `bash scripts/deploy-kind.sh` — cluster-i kind + imazhet + `k8s/`; `bash scripts/rolling-update.sh` — rolling update i matur
- `bash scripts/smoke.sh` — rruga e plotë pas deploy-it (exit ≠ 0 nëse dështon); `bash scripts/rollback-demo.sh` — version i keq + `rollout undo`
- `bash scripts/dev.sh` — nis shërbimet lokalisht pa Docker (vetëm `/health`; kërkon `npm install` në çdo shërbim)
- `node chaos/experiment.js --fault stop:redis` (ose `provider-hang:sms`, `stop:channel-workers`) — eksperiment chaos nën ngarkesë; `bash scripts/demo/f5-chaos.sh redis|sms|worker` për videon. Grafana :3000, Prometheus :9090, Jaeger :16686
- `npm test` — contract tests; duhet të kalojnë para çdo commit-i që prek ngjarjet ose kontratat
- `bash kontrolli/check-f1.sh`, `check-f2.sh`, `check-f3.sh`, `check-f4.sh` dhe `check-f5.sh` — duhet të kalojnë pa asnjë ✗ para çdo commit-i që prek dokumente ose shërbime (`check-f1.sh` kërkon portat 8081–8084 të lira: `docker compose down` më parë, dhe varësitë e shërbimeve: `npm run setup`)

## Stili

- Node 22, CommonJS, `'use strict'`, **pa varësi të jashtme** deri sa një ADR të vendosë ndryshe. ADR-007 lejon vetëm `pg` dhe `ioredis`, ADR-011 shton paketat `@opentelemetry/*` (versione të fiksuara); testet me `node:test`.
- Kodi dhe identifikuesit në **anglisht**; dokumentet, README dhe ditari në **shqip**.
- Çdo shërbim ka `GET /health` që kthen `200` dhe `{"status":"ok","service":"<emri>",...}`. Mos e hiq kurrë.
- `/health` (liveness) **nuk prek DB-në ose shërbime të tjera**; varësitë kontrollohen vetëm te `/ready` (readiness). Çdo `pg.Pool` ka dëgjues `error` edhe për lidhjet (`pool.on('connect', …)`).
- Imazhet: kurrë `latest`; çdo ndryshim kodi që shkon në cluster merr version të ri (`NOTIF_VERSION`), jo i njëjti tag me përmbajtje tjetër.
- Log në JSON, një rresht për ngjarje, me `trace_id` dhe `span_id`. **Kurrë** email, numër telefoni ose token push në log (vetëm ID marrësi).
- Metrikat që përdoren te `observability/` duhet të ekzistojnë në kod (`tests/contract/observability.contract.test.js` e kontrollon).
- `.env` dhe `contacts.json` nuk hyjnë kurrë në Git; vetëm `.env.example` dhe `contacts.example.json` me vlera shembulli.
- Gabimet nga API kthehen si `application/problem+json`.
- Commit-et: `type(shërbimi): përshkrim`, p.sh. `feat(intake-api): idempotency replay`.

## Çfarë NUK guxon të ndryshosh pa kërkesë të qartë nga njeriu

1. Numrat në `docs/slo.md` (99,9 %, 60 s, 0 dyfishime, 10x/1 min). Mund t'i matësh, jo t'i zbutësh.
2. ADR-të me status `Pranuar` — shto ADR të ri që e zëvendëson (`Zëvendëson ADR-00X`), mos e redakto të vjetrin.
3. Kontratat në `contracts/` — ndryshim që prish pajtueshmërinë kërkon rritje të `info.version` dhe shënim në ditar.
4. Pronësinë e të dhënave te `docs/architecture.md`.
5. `kontrolli/check-f1.sh` — mos e dobëso kontrollin për ta bërë të kalojë.
6. Portat 8081–8084 (dhe NodePort-et 30081, 30084, 30090 te `deploy/kind/`).
7. `maxUnavailable: 0`, readiness/liveness dhe `preStop` te `k8s/` — matjet te `docs/rolling-update.md` varen prej tyre.
8. Hapat e pipeline-it (`test` → `build` → `deploy`): mos hiq `needs`, testet ose smoke test-in që CI të kalojë.

## Rregulla të pandryshueshme të dizajnit

- **Asnjë dyfishim**: çdo dërgim kalon nga libri me çelës unik `(notification_id, channel)` *para* thirrjes te ofruesi.
- **Retry i kufizuar nga afati**: asnjë riprovim që fillon pas `accepted_at + 55 s`; shko drejtpërdrejt në DLQ.
- **Rate limit dhe breaker janë për ofrues**, jo globalë.

## Përkufizimi i "kryer"

1. `bash kontrolli/check-f1.sh` pa ✗.
2. Dokumenti përkatës është përditësuar (arkitektura, ADR, kontrata) në të njëjtin commit.
3. Ndryshimet e rëndësishme kanë rresht në `docs/journal/`.
4. Asnjë sekret ose çelës ofruesi në repo.

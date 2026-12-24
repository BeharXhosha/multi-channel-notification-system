# Njoftimet multi-kanal

[![CI](https://github.com/BeharXhosha/multi-channel-notification-system/actions/workflows/ci.yml/badge.svg)](https://github.com/BeharXhosha/multi-channel-notification-system/actions/workflows/ci.yml)

Një shërbim që dërgon **email, SMS dhe push** për aplikacionet e tjera. Aplikacioni bën një kërkesë të vetme (`POST /v1/notifications`), sistemi vendos në cilat kanale shkon sipas preferencave të marrësit, e dërgon, e riprovon kur dështon dhe e vë në DLQ nëse nuk ka shpresë — pa e dërguar kurrë dy herë te marrësi.

## Sfida kryesore

| Sfida | Si trajtohet |
|---|---|
| Fan-out në disa kanale | Një kërkesë → disa detyra dërgimi, një për kanal (ADR-001) |
| Retry me backoff | Backoff eksponencial me jitter, i kufizuar nga afati 60 s (ADR-003) |
| Dead-letter queue | Pas dështimit përfundimtar ose skadimit → `dlq-audit`, riderdhje manuale |
| Asnjë dyfishim | At-least-once + libër dërgimesh me çelës unik `(notification_id, channel)` (ADR-002) |
| Ofruesi SMS bie | Circuit breaker + rate limit për ofrues (ADR-003) |
| Fushatë 10x / minutë | Stream-e + punëtorë që shkallëzohen horizontalisht (SLO-4) |

## Si niset

**Mënyra më e lehtë:** hapni Docker Desktop, pastaj në dosjen e projektit:

```bash
npm start
```

Në Windows mjafton **dy-klik te `start.cmd`**. Komanda kontrollon Docker-in, nis të 10 kontejnerët (`docker compose up --build --wait`, me Prometheus, Grafana dhe Jaeger), nis panelin dhe hap **Konsolën** (http://localhost:8099/console), ku sistemi përdoret si nga një klient i vërtetë. Ndalja: `Ctrl+C`, pastaj `npm run stop` (ose `stop.cmd`).

**Mesazhe të vërteta në telefonin dhe email-in tuaj:** `npm run start:real` (ose `start-real.cmd`), me email përmes Gmail, SMS përmes Twilio/Telegram dhe push përmes aplikacionit ntfy. Udhëzimet hap pas hapi: [`docs/kanalet-reale.md`](docs/kanalet-reale.md).

Me komanda të veçanta:

```bash
git clone https://github.com/BeharXhosha/multi-channel-notification-system.git && cd multi-channel-notification-system
docker compose up --build -d --wait
bash kontrolli/check-f2.sh
```

Kërkon **Docker** (Compose v2) dhe **Node 22+** për skriptet. `compose.yaml` nis Redis (broker-i), Postgres (katër baza, një për shërbim), ofruesin e rremë dhe 4 shërbimet te portat 8081–8084. Ndalja: `docker compose down` (`-v` fshin edhe të dhënat).

Për `bash kontrolli/check-f1.sh` (nis shërbimet pa Docker) instaloni një herë varësitë e shërbimeve: `npm run setup` (bën `npm ci` në çdo `services/*`).

## Provo

```bash
# dërgo një njoftim
curl -X POST localhost:8081/v1/notifications -H 'content-type: application/json' -H 'Idempotency-Key: provo-0001' \
  -d '{"app_id":"app-123","recipient_id":"user-456","type":"otp","priority":"high","payload":{"body":"Kodi 123456"}}'
# ndiqe: ACCEPTED → ROUTED → SENT
curl localhost:8084/v1/audit/notifications/<notification_id>
```

| Komanda | Çka tregon |
|---|---|
| `npm run setup` | `npm ci` në çdo shërbim (duhet për `check-f1.sh` dhe `scripts/dev.sh`) |
| `npm start` | Gjithçka me një komandë: compose + paneli + Konsola në browser |
| `bash scripts/demo/f5-chaos.sh redis` | F5: Redis poshtë 30 s nën ngarkesë (`sms` = ofruesi ngec, `worker` = channel-workers ndalet); shikojeni në Grafana |
| `bash scripts/demo/f4-video.sh` | Menuja e videos F4: push që dështon → push i mirë → rollback → pastrim |
| `npm run demo` | **Paneli i demove** në browser: http://localhost:8099 — të njëjtat prova si `scripts/demo/`, me butona dhe numra live (për videon) |
| `npm test` | Contract tests (ngjarjet + thirrja `GET /v1/delivery-ledger`), pa Docker |
| `bash scripts/demo/1-duplicate.sh` | I njëjti mesazh dy herë → një efekt (HTTP dhe broker) |
| `bash scripts/demo/2-consumer-down.sh` | Ndal konsumuesin, dërgo, rinise → asgjë nuk humbet |
| `bash scripts/demo/3-contract-break.sh` | Prish kontratën → contract test-i dështon |
| `bash scripts/demo/4-outbox.sh` | Redis bie, pranimi vazhdon, outbox-i publikon kur kthehet |
| `bash chaos/redeliver.sh` | SLO-2: 1 000 ridërgime → 0 dyfishime (`--no-dedup` për krahasim) |
| `bash kontrolli/check-f2.sh --build` | Kontrolli i dorëzimit F2, me `docker compose up` |

## Kubernetes (F3)

Kërkon edhe **kind** dhe **kubectl** (Windows: `winget install Kubernetes.kind` dhe `winget install Kubernetes.kubectl`, pastaj rinisni terminalin). Skriptet ekzekutohen në **Git Bash**.

```bash
bash scripts/deploy-kind.sh            # krijon cluster-in "notif", ndërton + ngarkon imazhet, aplikon k8s/
kubectl -n notif get pods              # 11 pod-e: 4 shërbime × 2 + postgres, redis, fake-provider
bash scripts/rolling-update.sh         # rolling update nën ngarkesë: sa kërkesa, sa 5xx
bash kontrolli/check-f3.sh --cluster   # kontrolli i dorëzimit F3
bash scripts/deploy-kind.sh down       # fshin cluster-in
```

Nga laptopi: `intake-api` → http://127.0.0.1:30081 · `dlq-audit` → http://127.0.0.1:30084 · `fake-provider` → http://127.0.0.1:30090.

| Komanda | Çka tregon |
|---|---|
| `npm run demo` → http://localhost:8099/k8s | **Paneli F3**: pod-et live, ngarkesa për sekondë, butonat për rolling update dhe readiness |
| `bash scripts/rolling-update.sh --deployment all` | Të katër shërbimet përditësohen njëherësh nën ngarkesë |
| `bash scripts/deploy-kind.sh image 0.3.1` + `bash scripts/rolling-update.sh --mode image --tag 0.3.1` | Imazh i ri; versioni duket te `/health` |
| `bash scripts/rolling-update.sh --naive --rps 200 --mode restart` | Krahasim: pa readiness, pa preStop, pa drain → gabime |
| `bash scripts/demo/f3-readiness.sh` | Postgres bie → pod-et jo gati (0/1), hiqen nga Service-i, `RESTARTS` mbetet 0 |
| `node scripts/load.js --rps 50 --duration 30` | Vetëm ngarkesa (te `127.0.0.1:30081`) |

**Probleme të njohura në Windows:** nëse kind ndalet te *"Starting control-plane"* me paralajmërimin *"cgroup v1 is deprecated"*, sigurohuni që po përdorni `deploy/kind/kind-config.yaml` (fikson Kubernetes v1.32, që punon me cgroup v1): `kind delete cluster --name notif` dhe `bash scripts/deploy-kind.sh` sërish. nëse `kind load docker-image` dështon me *"content digest … not found"*, çaktivizoni te Docker Desktop → Settings → General → *"Use containerd for pulling and storing images"*, ose përdorni Kubernetes-in e Docker Desktop me `EXISTING=1 bash scripts/deploy-kind.sh`.

Vendimet: [ADR-008](docs/adr/008-kubernetes-probat-dhe-rolling-update.md) · matjet: [`docs/rolling-update.md`](docs/rolling-update.md).

## CI/CD (F4)

Çdo push (në çdo branch) dhe çdo pull request te `main` kalon nga [`.github/workflows/ci.yml`](.github/workflows/ci.yml):

```
1 · Teste  ──►  2 · Build + push (5 imazhe → ghcr.io)  ──►  3 · Deploy në kind → smoke test → rollback i provuar
```

Nëse një hap dështon, hapat pas tij **nuk nisen**: një test i thyer nuk arrin kurrë te build-i ose deploy-i.

- **Ekzekutimi i suksesshëm:** [CI · run 48256202738 (main, 8b4aa8c)](https://github.com/BeharXhosha/multi-channel-notification-system/actions/runs/48256202738): Teste ✓ → 5 imazhe ✓ → deploy në kind ✓ → smoke ✓ → rollback ✓, 3 min 50 s. Një push me test të thyer që e ndalon pipeline-in: [run 48255514747](https://github.com/BeharXhosha/multi-channel-notification-system/actions/runs/48255514747) (build dhe deploy: skipped). Repoja është private: linqet hapen për bashkëpunëtorët e repos.
- **Imazhet:** `ghcr.io/beharxhosha/notif/<shërbimi>:<commit-sha>` (tag = commit, kurrë `latest`)
- **Smoke test:** `bash scripts/smoke.sh`: dërgon një njoftim dhe pret ACCEPTED → ROUTED → SENT (sms + email)
- **Kthimi mbrapsht:** `kubectl -n notif rollout undo deployment/intake-api`, i provuar në çdo ekzekutim: [`docs/rollback.md`](docs/rollback.md)
- Vendimet: [ADR-009](docs/adr/009-ci-cd-github-actions.md)

### Rregulli për `main`

Repoja është private pa GitHub Pro, ndaj GitHub nuk e zbaton automatikisht branch protection. Rregulli që ndjekim (dhe që aktivizohet te *Settings → Rules → Rulesets* kur repoja ka Pro / Student Developer Pack):

1. **Asnjë push direkt me kod të patestuar:** ndryshimet bëhen në një branch (`feature/...`) dhe hyjnë në `main` me **pull request**.
2. **Merge vetëm kur CI është i gjelbër:** kërkohen kontrollet `1 · Teste` dhe `3 · Deploy në kind + smoke + rollback`.
3. **Pa force-push dhe pa fshirje** të `main` dhe të tag-ëve `f*`.
4. Ndryshimet vetëm në `docs/**` ose `*.md` nuk nisin pipeline-in (`paths-ignore`).

## Rezilienca + observabiliteti (F5)

Pas `npm start` (ose `docker compose up --build -d --wait`):

| Mjeti | Adresa | Çka tregon |
|---|---|---|
| **Grafana** | http://localhost:3000 | Paneli *Njoftimet · RED*: shërbimet, Redis, breaker-at, alarmet, Rate · Errors · Duration, koha deri në SENT |
| **Prometheus** | http://localhost:9090/alerts | 10 alarme (`observability/rules.yml`): `RedisUnreachable`, `OutboxBacklog`, `CircuitBreakerOpen`, `TerminalSLOBreached`… |
| **Jaeger** | http://localhost:16686 | Gjurmët: një njoftim = një gjurmë nëpër 4 shërbime. Konsola tregon lidhjen pas çdo dërgimi |

- **Rezilienca:** timeout në çdo thirrje (ofruesi 3 s, Redis 2 s, Postgres 5 s) · riprovim me backoff eksponencial + *full jitter* (1–16 s) · circuit breaker për ofrues (5 dështime → OPEN 15 s) · bulkhead (një cikël për stream) · riprovim i sigurt përmes librit `(notification_id, channel)`.
- **Loget:** çdo rresht ka `trace_id`; çdo përgjigje HTTP ka header-in `x-trace-id`.
- **Kaosi** (`node chaos/experiment.js --fault stop:redis|provider-hang:sms|…`): Redis poshtë 30 s → API 100 % 202, rikuperim **4,7 s**, 0 humbje, 0 dyfishime. Ofruesi SMS ngec 30 s → email/push p95 **27–29 s → 0,5 s** pas F5. Raportet: [`docs/chaos/`](docs/chaos/).
- Vendimet: [ADR-011](docs/adr/011-observabiliteti-opentelemetry.md) · udhëzuesi: [`docs/observability.md`](docs/observability.md)

## Shërbimet

| Shërbimi | Porta | Roli | Zotëron të dhënat |
|---|---|---|---|
| `intake-api` | 8081 | Pranon kërkesat, idempotencë, outbox | kërkesat, çelësat idempotencës, outbox |
| `preference-router` | 8082 | Preferencat e marrësit, routing, fan-out | preferencat, rregullat e routing |
| `channel-workers` | 8083 | Punëtorët email/SMS/push, retry, breaker, rate limit | libri i dërgimeve, gjendja e breaker-it |
| `dlq-audit` | 8084 | DLQ, riderdhje, auditim | letrat e vdekura, regjistri i auditimit |
| `fake-provider` (`tools/`) | 8090 | Ofrues i rremë për teste; numëron thirrjet sipas `delivery_id` | — |
| `real-provider` (`tools/`) | 8091 | Ofrues i vërtetë (Gmail SMTP, Twilio, Telegram, ntfy), vetëm me `npm run start:real` | kontaktet (`contacts.json`, jashtë Git-it) |

## Dokumentet

- [`docs/architecture.md`](docs/architecture.md) — C4 niveli 1 dhe 2, pronësia e të dhënave
- [`docs/communication.md`](docs/communication.md) — harta e komunikimit: thirrje vs ngjarje, timeout, retry, idempotenca
- [`docs/slo.md`](docs/slo.md) — SLO-të me numra dhe si matën
- [`docs/adr/`](docs/adr/) — vendimet e arkitekturës (11 ADR)
- [`docs/risks.md`](docs/risks.md) — rreziqet (9 rreziqe)
- [`contracts/`](contracts/) — OpenAPI për çdo shërbim dhe JSON Schema për ngjarjet (`contracts/events/`)
- [`AGENTS.md`](AGENTS.md) — rregullat për agjentin e kodimit
- [`docs/rolling-update.md`](docs/rolling-update.md) — rolling update i matur nën ngarkesë (F3)
- [`docs/rollback.md`](docs/rollback.md) — kthimi mbrapsht, i provuar (F4)
- [`docs/observability.md`](docs/observability.md) — Prometheus, Grafana, Jaeger, alarmet dhe rezilienca (F5)
- [`docs/chaos/`](docs/chaos/) — eksperimentet chaos me hipotezë dhe numra para/pas (F5)
- [`docs/kanalet-reale.md`](docs/kanalet-reale.md) — email, SMS dhe push të vërtetë në telefonin tuaj
- [`k8s/`](k8s/) — Deployment + Service për çdo shërbim; [`deploy/kind/`](deploy/kind/) — cluster-i kind dhe NodePort-et
- [`docs/journal/f1.md`](docs/journal/f1.md), [`docs/journal/f2.md`](docs/journal/f2.md), [`docs/journal/f3.md`](docs/journal/f3.md), [`docs/journal/f4.md`](docs/journal/f4.md), [`docs/journal/f5.md`](docs/journal/f5.md) — ditari i inxhinierit

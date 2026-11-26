# Njoftimet multi-kanal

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

**Probleme të njohura në Windows:** nëse `kind load docker-image` dështon me *"content digest … not found"*, çaktivizoni te Docker Desktop → Settings → General → *"Use containerd for pulling and storing images"*, ose përdorni Kubernetes-in e Docker Desktop me `EXISTING=1 bash scripts/deploy-kind.sh`.

Vendimet: [ADR-008](docs/adr/008-kubernetes-probat-dhe-rolling-update.md) · matjet: [`docs/rolling-update.md`](docs/rolling-update.md).

## Shërbimet

| Shërbimi | Porta | Roli | Zotëron të dhënat |
|---|---|---|---|
| `intake-api` | 8081 | Pranon kërkesat, idempotencë, outbox | kërkesat, çelësat idempotencës, outbox |
| `preference-router` | 8082 | Preferencat e marrësit, routing, fan-out | preferencat, rregullat e routing |
| `channel-workers` | 8083 | Punëtorët email/SMS/push, retry, breaker, rate limit | libri i dërgimeve, gjendja e breaker-it |
| `dlq-audit` | 8084 | DLQ, riderdhje, auditim | letrat e vdekura, regjistri i auditimit |
| `fake-provider` (`tools/`) | 8090 | Ofrues i rremë për teste; numëron thirrjet sipas `delivery_id` | — |

## Dokumentet

- [`docs/architecture.md`](docs/architecture.md) — C4 niveli 1 dhe 2, pronësia e të dhënave
- [`docs/communication.md`](docs/communication.md) — harta e komunikimit: thirrje vs ngjarje, timeout, retry, idempotenca
- [`docs/slo.md`](docs/slo.md) — SLO-të me numra dhe si matën
- [`docs/adr/`](docs/adr/) — vendimet e arkitekturës (8 ADR)
- [`docs/risks.md`](docs/risks.md) — rreziqet (9 rreziqe)
- [`contracts/`](contracts/) — OpenAPI për çdo shërbim dhe JSON Schema për ngjarjet (`contracts/events/`)
- [`AGENTS.md`](AGENTS.md) — rregullat për agjentin e kodimit
- [`docs/rolling-update.md`](docs/rolling-update.md) — rolling update i matur nën ngarkesë (F3)
- [`k8s/`](k8s/) — Deployment + Service për çdo shërbim; [`deploy/kind/`](deploy/kind/) — cluster-i kind dhe NodePort-et
- [`docs/journal/f1.md`](docs/journal/f1.md), [`docs/journal/f2.md`](docs/journal/f2.md), [`docs/journal/f3.md`](docs/journal/f3.md) — ditari i inxhinierit

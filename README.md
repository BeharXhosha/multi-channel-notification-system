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
- [`docs/adr/`](docs/adr/) — vendimet e arkitekturës (7 ADR)
- [`docs/risks.md`](docs/risks.md) — rreziqet (9 rreziqe)
- [`contracts/`](contracts/) — OpenAPI për çdo shërbim dhe JSON Schema për ngjarjet (`contracts/events/`)
- [`AGENTS.md`](AGENTS.md) — rregullat për agjentin e kodimit
- [`docs/journal/f1.md`](docs/journal/f1.md), [`docs/journal/f2.md`](docs/journal/f2.md) — ditari i inxhinierit

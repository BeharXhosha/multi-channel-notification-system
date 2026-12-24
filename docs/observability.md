# Observabiliteti dhe rezilienca (F5)

Si e shohim sistemin kur punon dhe kur prishet. Vendimet janë te [ADR-011](adr/011-observabiliteti-opentelemetry.md) (observabiliteti)
dhe [ADR-003](adr/003-circuit-breaker-dhe-rate-limit.md) (rezilienca). Eksperimentet me numra janë te [`docs/chaos/`](chaos/).

## Si hapet

```bash
npm start            # ose: docker compose up --build -d --wait
```

| Çfarë | Adresa | Për çfarë |
|---|---|---|
| Grafana | http://localhost:3000 | Dashboard-i **"Njoftimet · RED + rezilienca (F5)"** hapet vetë (pa fjalëkalim, vetëm lokalisht) |
| Prometheus | http://localhost:9090/alerts | Alarmet: *inactive* (gjelbër), *pending* (po pret `for`), *firing* (i ndezur) |
| Jaeger | http://localhost:16686 | Gjurmët: zgjidh *Service* `intake-api` → *Find Traces* |
| Konsola | http://localhost:8099/console | Pas çdo dërgimi del lidhja **"shiko gjurmën në Jaeger"** |
| Metrikat e papërpunuara | http://localhost:8081/metrics (8082, 8083, 8084) | Ajo që lexon Prometheus |

## Rezilienca: çfarë bën kodi kur diçka prishet

| Mekanizmi | Ku | Si |
|---|---|---|
| **Timeout** në çdo thirrje sinkrone | të gjitha | ofruesi 3 s (`AbortSignal.timeout`), ledger 500 ms, Postgres `connectionTimeoutMillis` 3 s + `statement_timeout` 5 s, Redis `commandTimeout` 2 s |
| **Retry me exponential backoff + full jitter** | `channel-workers/resilience.js` | vonesa = rastësi(0,1–1, 2, 4, 8, 16 s), përmes ZSET-it `delivery.retry`; vetëm nëse `tani + vonesa + 3 s ≤ deadline_at`, përndryshe DLQ |
| | `intake-api` (relay) | Redis poshtë: 0,5 → 8 s me jitter; kur Redis kthehet, publikon menjëherë |
| | `dlq-audit/ledger-client.js` | 2 riprovime: 0–100 ms, 0–200 ms |
| | konsumuesit, ioredis | rilidhja dhe gabimet e leximit: 0,25 → 2 s me jitter |
| **Circuit breaker** për ofrues | `channel-workers/resilience.js` | OPEN pas 5 dështimesh radhazi ose ≥ 50 % në 10 s (min. 20); 15 s; HALF_OPEN me 3 sonda |
| **Rate limit** për ofrues | `channel-workers` | token bucket 200/s për kanal për pod; teprica pret, DLQ nëse pritja kalon afatin |
| **Bulkhead** | `consumer.js` | çdo stream ka ciklin dhe lidhjen e vet: SMS që ngec nuk bllokon email/push |
| **Retry të sigurt** | `delivery_ledger` | çelësi `delivery_id` + compare-and-set mbi `attempt`: dy kopje të të njëjtit riprovim nuk dërgojnë dy herë; pas timeout-i pyetet ofruesi para ridërgimit |

## Panelet e Grafana-s

**Rreshti 1 · Gjendja tani:** `up` për çdo shërbim, lidhja me Redis, gjendja e breaker-it (CLOSED/HALF_OPEN/OPEN),
tabela e alarmeve që po digjen, dyfishimet te marrësi (SLO-2, duhet 0), DLQ.

**Rreshti 2 · RED:**
- **Rate:** `sum by (job) (rate(http_requests_total[1m]))`
- **Errors:** % e përgjigjeve 5xx
- **Duration:** `histogram_quantile(0.95, …http_request_duration_seconds_bucket…)` me vijën 200 ms (SLO-3)

**Rreshti 3 · Rruga e njoftimit:** pranuar vs dërguar/s, koha deri në SENT/DLQ (p95/p99, vija 60 s = SLO-1),
outbox-i dhe mesazhet pa XACK.

**Rreshti 4 · Rezilienca:** thirrjet te ofruesit sipas rezultatit, p95 i ofruesit, breaker + riprovime + DLQ,
shpërndarja e vonesave të riprovimit (jitter), memoria dhe event loop.

## Alarmet (`observability/rules.yml`)

| Alarmi | Kur ndizet | Lidhja |
|---|---|---|
| `ServiceDown` | `up == 0` për 15 s | kontejner/pod i ndalur |
| `RedisUnreachable` | `redis_connected == 0` për 10 s | rreziku "brokeri bie" (F1) |
| `OutboxBacklog` | rreshti më i vjetër i outbox-it > 10 s, për 10 s | SLO-1 në rrezik |
| `CircuitBreakerOpen` | breaker OPEN për 5 s | ofruesi bie (ADR-003) |
| `HighErrorRate` | > 5 % 5xx për 1 min | SLO-3 |
| `IntakeLatencyP95High` | p95 i `POST /v1/notifications` > 200 ms për 2 min | SLO-3 |
| `TerminalSLOBreached` | < 99,9 % e dërgimeve brenda 60 s (5 min) | SLO-1 |
| `DeliveriesToDLQ` | ndonjë dërgim në DLQ në 5 min | SLO-1 (DLQ = përfundim, por duhet parë) |
| `DuplicateDelivered` | marrësi mori diçka dy herë | SLO-2 |
| `StreamBacklog` | > 200 mesazhe pa XACK për 1 min | konsumues i ngecur |

## Gjurmët dhe log-et

- Çdo përgjigje HTTP ka header-in `x-trace-id`. Çdo rresht logu brenda një kërkese ose mesazhi ka `trace_id` dhe `span_id`:
  ```bash
  docker compose logs --no-log-prefix | grep <trace_id>
  ```
  Kjo jep rreshtat nga të katër shërbimet për atë njoftim. Në Jaeger, `http://localhost:16686/trace/<trace_id>` jep pemën e span-eve.
- Një gjurmë tipike: `intake-api POST` → `pg.query INSERT` → `publish notifications.accepted` → `preference-router process notifications.accepted`
  → `channel-workers process delivery.sms` → `POST` (ofruesi) → `dlq-audit process audit.events`.
- Log-et nuk mbajnë kurrë email, numër telefoni ose token (AGENTS.md): vetëm `recipient_id`, `delivery_id` dhe `trace_id`.

## Chaos: si përsëritet

```bash
bash scripts/demo/f5-chaos.sh redis     # Redis poshtë 30 s nën ngarkesë (shiko Grafana-n ndërkohë)
bash scripts/demo/f5-chaos.sh sms       # ofruesi i SMS-ve ngec 30 s
```

Ose drejtpërdrejt: `node chaos/experiment.js --fault stop:redis --rps 10 --duration 75 --fault-at 15 --fault-for 30`.
Mjeti shkruan tabelat para/gjatë/pas dhe JSON-in te `docs/measurements/f5/`.

Variablat `CIRCUIT_BREAKER=off` dhe `RETRY_JITTER=off` te `channel-workers` ekzistojnë **vetëm për matje** (sjellja e F4). Kurrë në prodhim.

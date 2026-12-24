# Arkitektura

## Parimet

1. **Pranimi i shpejtë dhe i qëndrueshëm** — pas `202` kërkesa është e ruajtur dhe nuk humbet.
2. **Gjithçka pas pranimit është asinkrone** dhe kalon nga stream-e (ADR-001).
3. **Asnjë dyfishim** me at-least-once + marrës idempotent (ADR-002).
4. **Izolim i dështimit të ofruesit** — breaker dhe rate limit për ofrues (ADR-003).
5. **Çdo shërbim zotëron të dhënat e veta** (ADR-005).
6. **Thirrje HTTP vetëm në skaje, ngjarje për gjithçka pas pranimit** (ADR-006). Harta e plotë: [`communication.md`](communication.md).

---

## C4 · Niveli 1: Konteksti i sistemit

```mermaid
C4Context
  title Njoftimet multi-kanal — konteksti (niveli 1)

  Person(operator, "Operatori", "Shqyrton DLQ, ridërgon, shikon auditimin")
  System_Ext(apps, "Aplikacionet klient", "Shërbime që kërkojnë të njoftojnë përdoruesit e tyre")
  System(notif, "Njoftimet multi-kanal", "Pranon kërkesa, zgjedh kanalet, dërgon email/SMS/push, riprovon, auditim")
  System_Ext(emailp, "Ofruesi i email-it", "SMTP / API email")
  System_Ext(smsp, "Ofruesi i SMS-it", "API SMS (mund të bjerë)")
  System_Ext(pushp, "Ofruesi i push-it", "FCM / APNs")
  Person(recipient, "Marrësi", "Merr njoftimin në pajisje")

  Rel(apps, notif, "Kërkon njoftim", "HTTPS + Idempotency-Key")
  Rel(operator, notif, "Administron DLQ", "HTTPS")
  Rel(notif, emailp, "Dërgon email", "HTTPS/SMTP")
  Rel(notif, smsp, "Dërgon SMS", "HTTPS")
  Rel(notif, pushp, "Dërgon push", "HTTPS")
  Rel(emailp, recipient, "Email")
  Rel(smsp, recipient, "SMS")
  Rel(pushp, recipient, "Push")
```

---

## C4 · Niveli 2: Kontejnerët

```mermaid
C4Container
  title Njoftimet multi-kanal — kontejnerët (niveli 2)

  System_Ext(apps, "Aplikacionet klient", "")
  Person(operator, "Operatori", "")

  System_Boundary(sys, "Njoftimet multi-kanal") {
    Container(intake, "intake-api", "Node 22 :8081", "Pranon kërkesat, idempotencë, outbox")
    ContainerDb(intakedb, "intake DB", "Postgres (skema intake)", "notification_requests, idempotency_keys, outbox")

    ContainerQueue(streamA, "notifications.accepted", "Redis Stream", "Njoftime të pranuara për routing")

    Container(router, "preference-router", "Node 22 :8082", "Preferencat e marrësit, fan-out sipas kanaleve")
    ContainerDb(routerdb, "router DB", "Postgres (skema router)", "preferences, routing_rules")

    ContainerQueue(streamD, "delivery.email / .sms / .push", "Redis Streams", "Një stream për kanal")

    Container(workers, "channel-workers", "Node 22 :8083", "Punëtorë email/SMS/push, retry, breaker, rate limit")
    ContainerDb(workerdb, "workers DB", "Postgres (skema workers)", "delivery_ledger (dedup), breaker state")
    ContainerQueue(streamR, "delivery.retry", "Redis ZSET", "Riprovime me vonesë (score = run_at)")

    ContainerQueue(streamX, "delivery.dead + audit.events", "Redis Streams", "Dështime përfundimtare dhe ngjarje auditimi")

    Container(dlq, "dlq-audit", "Node 22 :8084", "DLQ, riderdhje, regjistri i auditimit")
    ContainerDb(dlqdb, "dlq DB", "Postgres (skema dlq)", "dead_letters, audit_log (append-only)")
  }

  System_Ext(emailp, "Ofruesi email", "")
  System_Ext(smsp, "Ofruesi SMS", "")
  System_Ext(pushp, "Ofruesi push", "")

  Rel(apps, intake, "POST /v1/notifications", "HTTPS")
  Rel(intake, intakedb, "Shkruan kërkesë + outbox", "SQL transaksion")
  Rel(intake, streamA, "Publikon nga outbox")
  Rel(streamA, router, "Konsumon")
  Rel(router, routerdb, "Lexon preferencat")
  Rel(router, streamD, "Fan-out: një detyrë/kanal")
  Rel(streamD, workers, "Konsumon")
  Rel(workers, workerdb, "Rezervon çelësin para dërgimit")
  Rel(workers, streamR, "Dështim i përkohshëm → retry me backoff")
  Rel(streamR, workers, "Rikthehet pas backoff-it")
  Rel(workers, emailp, "Dërgon", "HTTPS timeout 3 s")
  Rel(workers, smsp, "Dërgon", "HTTPS timeout 3 s")
  Rel(workers, pushp, "Dërgon", "HTTPS timeout 3 s")
  Rel(workers, streamX, "Dështim përfundimtar / ngjarje auditimi")
  Rel(streamX, dlq, "Konsumon")
  Rel(dlq, dlqdb, "Shkruan")
  Rel(dlq, workers, "GET /v1/delivery-ledger/{id} para riderdhjes", "HTTP timeout 500 ms")
  Rel(operator, dlq, "GET /v1/dlq, POST riderdhje", "HTTPS")
```

---

## Pse i kemi prerë shërbimet kështu

Kufijtë ndjekin **arsyen e ndryshimit** dhe **profilin e ngarkesës**, jo shtresat teknike.

| Prerja | Arsyeja |
|---|---|
| `intake-api` i ndarë | I vetmi shërbim i ekspozuar te klientët; duhet të mbetet i shpejtë (SLO-3) dhe pa varësi ofruesish. Shkallëzohet me kërkesat hyrëse |
| `preference-router` i ndarë | Preferencat ndryshojnë nga rregulla biznesi (orë heshtjeje, opt-out), jo nga ofruesit. Fan-out është vendim, jo dërgim. Ka të dhëna personale të ndara nga punëtorët |
| `channel-workers` të veçuar | Flet me botën e jashtme: breaker, rate limit, timeout. Shkallëzohen sipas stream-it, jo kërkesave. Ofrues i ngadaltë nuk bllokon pranimin |
| `dlq-audit` i veçuar | Auditimi duhet të jetë append-only dhe i pavarur nga dërgimi; ka cikël jete tjetër dhe operator njerëzor |

---

## Pronësia e të dhënave

| Shërbimi | Zotëron (vetëm ai shkruan) | Lexuesit e tjerë |
|---|---|---|
| `intake-api` | `notification_requests`, `idempotency_keys`, `outbox` | Asnjë drejtpërdrejt; të tjerët marrin ngjarje |
| `preference-router` | `preferences`, `routing_rules` | Pyetet me API (`/v1/routes/resolve`), nuk lexohet drejtpërdrejt |
| `channel-workers` | `delivery_ledger`, gjendja e breaker-it dhe token bucket | `dlq-audit` merr ngjarje, jo tabela |
| `dlq-audit` | `dead_letters`, `audit_log` | Operatori me API |

**Rregulli**: asnjë shërbim nuk lexon bazën e tjetrit. Ndryshimet publikohen si ngjarje.

---

## Rrjedha e një njoftimi

1. Klienti bën `POST /v1/notifications` me `Idempotency-Key`. `intake-api` ruan kërkesën dhe outbox-in në një transaksion, kthen `202`.
2. Publikusit lexon outbox dhe shkruan në `notifications.accepted`.
3. `preference-router` merr njoftimin, zbaton preferencat dhe publikon një detyrë për secilin kanal (**fan-out**).
4. `channel-workers` merr detyrën, **rezervon çelësin** `(notification_id, channel)` në libër, kalon nga breaker dhe rate limit, dërgon.
5. Sukses → `SENT`. Dështim i përkohshëm → `delivery.retry` me backoff (vetëm nëse afati lejon). Dështim përfundimtar → `delivery.dead`.
6. `dlq-audit` ruan letrat e vdekura; operatori mund t'i riderdhë.

---

## Gjendja e implementimit (F2)

Rrjedha më lart punon e plotë me `docker compose up`. Ndryshe nga dizajni: retry-i në F2 bëhet me `XAUTOCLAIM` çdo 5 s (jo ende me `delivery.retry` ZSET dhe backoff me jitter), dhe breaker/rate limit mungojnë — vijnë në F5. Detajet: [`communication.md`](communication.md) · "Gjendja në F2".

---

## Vendosja në Kubernetes (F3)

E njëjta arkitekturë, në një cluster kind lokal (ADR-008). Çdo shërbim ka 2 kopje, Postgres dhe Redis nga një me PVC. Pronësia e të dhënave nuk ndryshon: Postgres mbetet një instancë me katër baza dhe katër përdorues të ndarë (ADR-005).

```mermaid
flowchart LR
  laptop["Laptopi<br/>127.0.0.1:30081 / 30084 / 30090"]
  subgraph kind["cluster kind 'notif' · namespace notif"]
    np["Service NodePort<br/>(deploy/kind/nodeports.yaml)"]
    subgraph apps["Deployments · 2 kopje · RollingUpdate maxUnavailable 0"]
      ia["intake-api ×2"]
      pr["preference-router ×2"]
      cw["channel-workers ×2"]
      da["dlq-audit ×2"]
    end
    pg[("postgres ×1<br/>PVC 1Gi")]
    rd[("redis ×1<br/>PVC 1Gi")]
    fp["fake-provider ×1"]
  end
  laptop --> np --> ia
  np --> da
  ia & pr & cw & da --> pg
  ia & pr & cw & da --> rd
  cw --> fp
  da -- "HTTP /v1/delivery-ledger" --> cw
```

| Probe | Rruga | Çfarë do të thotë | Çfarë bën Kubernetes kur dështon |
|---|---|---|---|
| readiness | `GET /ready` | DB përgjigjet (`SELECT 1` < 1 s), skema gati, nuk po ndalet | e heq pod-in nga Service-i, nuk e rinis |
| liveness | `GET /health` | procesi jeton (pa DB, pa shërbime të tjera) | e rinis kontejnerin pas 3 dështimeve (30 s) |

Rolling update: `maxUnavailable: 0`, `maxSurge: 1`, `minReadySeconds: 3`, `preStop: sleep 5` dhe ndalje e butë në kod (`lifecycle.js`). Matjet: [`rolling-update.md`](rolling-update.md).

---

## Retry dhe afati prej 60 s

Çdo detyrë mban `deadline_at = accepted_at + 55 s`. Vonesa bazë: 1, 2, 4, 8, 16 s me *full jitter*. Riprovim planifikohet vetëm nëse `now + vonesë + 3 s ≤ deadline_at`; përndryshe shkon në DLQ. Gjendje përfundimtare garantohet brenda ≤ 58 s nga dizajni.

Që nga F5 kjo është e implementuar: riprovimet ruhen në ZSET-in `delivery.retry` (Redis) me kohën e radhës dhe kthehen në stream
me një skript Lua atomik; `delivery_ledger.next_attempt_at` dhe compare-and-set mbi `attempt` garantojnë që vetëm një kopje e merr
riprovimin. Circuit breaker-i (5 dështime radhazi ose ≥ 50 % në 10 s → OPEN 15 s → HALF_OPEN me 3 prova) dhe rate limit-i
(200/s) janë **për ofrues dhe për pod**. Çdo stream ka ciklin dhe lidhjen e vet Redis (bulkhead), që një ofrues i ngecur të mos
bllokojë kanalet e tjera. Matjet: [`docs/chaos/`](chaos/).

## Observabiliteti (F5)

```
4 shërbimet ──/metrics──► Prometheus (alarme) ──► Grafana (paneli RED)
     │
     └──OTLP/HTTP (traceparent në HTTP dhe në Redis Streams)──► Jaeger
```

- Çdo shërbim ekspozon `GET /metrics` (format Prometheus) dhe dërgon gjurmë OpenTelemetry. `traceparent` ruhet në outbox dhe si
  fushë në çdo mesazh stream-i, kështu që një njoftim jep **një gjurmë nëpër 4 shërbime**.
- Çdo rresht logu ka `trace_id` dhe `span_id`; asnjë email, numër ose token.
- Prometheus, Grafana dhe Jaeger janë mjete, jo shërbime të sistemit: nuk zotërojnë të dhëna të domenit, dhe sistemi punon edhe pa to
  (eksporti i gjurmëve ka timeout 2 s dhe radhë të kufizuar). Pronësia e të dhënave më sipër nuk ndryshon.
- Vendimi: [ADR-011](adr/011-observabiliteti-opentelemetry.md) · udhëzuesi: [`docs/observability.md`](observability.md)

---

## Kontratat mes shërbimeve (stream events)

Fusha të përbashkëta: `event_id`, `notification_id`, `occurred_at`, `schema_version`.

| Stream | Fusha specifike |
|---|---|
| `notifications.accepted` | `app_id`, `recipient_id`, `type`, `priority`, `payload`, `accepted_at` |
| `delivery.<channel>` | `delivery_id`, `notification_id`, `channel`, `attempt`, `deadline_at`, `payload` |
| `delivery.dead` | `delivery_id`, `reason` (`provider_down\|deadline\|rejected\|max_attempts`), `last_error` |
| `audit.events` | `delivery_id?`, `state` (`ACCEPTED\|ROUTED\|SENDING\|SENT\|RETRY\|DEAD`), `detail` |

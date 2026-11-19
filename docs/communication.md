# Komunikimi · Njoftimet multi-kanal

Broker-i: **Redis Streams** (ADR-001). Thirrjet sinkrone: HTTP me timeout. Ngjarjet: asinkron, të paktën një herë (at-least-once). Ndarja thirrje/ngjarje është vendosur te ADR-006.

**Rregulli:** thirrje HTTP vetëm kur dikush pret përgjigjen *tani* (klienti që pret `202`, operatori që pret përgjigjen e riderdhjes). Gjithçka pas pranimit kalon me ngjarje, që dështimi i një ofruesi ose shërbimi të mos e bllokojë pranimin.

## Lidhjet

| Nga | Te | Lloji | Çka dërgohet | Timeout | Retry | Kur dështon | Çelësi i idempotencës |
|---|---|---|---|---|---|---|---|
| Klienti | `intake-api` | Thirrje HTTP (pret) | `POST /v1/notifications` me `app_id`, `recipient_id`, `type`, `priority`, `payload` | 2 000 ms (te klienti) | 3 herë, backoff 200 / 400 / 800 ms, **i njëjti** `Idempotency-Key` | `503`/`429` → klienti riprovon; asgjë nuk pranohet gjysmë (kërkesa + outbox në një transaksion) | Header `Idempotency-Key` (8–128 karaktere) |
| `intake-api` | `preference-router` | Ngjarje (nuk pret) | `notifications.accepted` nga outbox | — | Relay-i provon çdo 500 ms derisa `published_at` të vendoset; router-i e riprovon një mesazh pa `XACK` pas 10 s (`XAUTOCLAIM`) | Rreshti mbetet në outbox; publikohet kur Redis kthehet. Asgjë nuk humbet | `event_id` = `notification_id` |
| `preference-router` | `channel-workers` | Ngjarje (nuk pret) | `delivery.email` / `delivery.sms` / `delivery.push`, një detyrë për kanal (fan-out) | — | Pa `XACK` → ridorëzim nga grupi i konsumatorëve (`XAUTOCLAIM` pas 5 s) | Router-i rinis dhe e bën sërish fan-out; detyrat e dyfishta i ndalon libri | `delivery_id` = `{notification_id}:{channel}` |
| `channel-workers` | Ofruesi (email/SMS/push) | Thirrje HTTP (pret) | Mesazhi te ofruesi i kanalit | 3 000 ms | **F2:** riprovim çdo 5 s, vetëm nëse `now + 5 s + 3 s ≤ deadline_at`. **F5:** backoff 1, 2, 4, 8, 16 s + full jitter (ADR-003) | Pas afatit → `delivery.dead` (`provider_down`); 4xx → `rejected`. Breaker (F5) hapet pas 5 dështimeve radhazi | `delivery_id` si client reference te ofruesi |
| `channel-workers` | `dlq-audit` | Ngjarje (nuk pret) | `delivery.dead` (dështim përfundimtar) dhe `audit.events` (çdo ndryshim gjendjeje) | — | Ridorëzim nga stream-i deri në `XACK` | Ngjarjet presin në stream; dërgimi te marrësit **nuk** ndalet | `delivery.dead`: `delivery_id`; `audit.events`: `event_id` |
| `dlq-audit` | `channel-workers` | Thirrje HTTP (pret) | `GET /v1/delivery-ledger/{delivery_id}` para riderdhjes, që të mos riderdhet diçka tashmë `SENT` | 500 ms | 2 herë, 100 / 200 ms (GET është idempotent) | Operatori merr `503`; letra **mbetet** në DLQ, nuk riderdhet verbërisht | — (vetëm lexim) |
| `dlq-audit` | `channel-workers` | Ngjarje (nuk pret) | Riderdhje në `delivery.<channel>` me `deadline_at = now + 60 s` | — | Ridorëzim nga stream-i | Letra mbetet `REDRIVING`; operatori e sheh te `/v1/dlq` | `delivery_id`; libri lejon `FAILED → SENDING`, kurrë pas `SENT` |

## Ngjarjet

Fusha të përbashkëta për çdo ngjarje: `event_id`, `notification_id`, `occurred_at`, `schema_version`. Në Redis çdo mesazh ka dy fusha: `event_id` dhe `data` (ngjarja si JSON). Skemat janë te [`contracts/events/`](../contracts/events/) dhe kontrollohen nga `npm test`.

| Ngjarja | Prodhuesi | Konsumuesit | Fushat | Skema |
|---|---|---|---|---|
| `notifications.accepted` | `intake-api` (nga outbox) | `preference-router` | `app_id`, `recipient_id`, `type`, `priority`, `payload`, `accepted_at` | [`notifications.accepted.v1`](../contracts/events/notifications.accepted.v1.schema.json) |
| `delivery.email` / `delivery.sms` / `delivery.push` | `preference-router`; `dlq-audit` (riderdhje) | `channel-workers` | `delivery_id`, `channel`, `attempt`, `deadline_at`, `recipient_id`, `type`, `payload`, `redrive?` | [`delivery.v1`](../contracts/events/delivery.v1.schema.json) |
| `delivery.dead` | `channel-workers` | `dlq-audit` | `delivery_id`, `channel`, `reason` (`provider_down\|deadline\|rejected\|max_attempts`), `last_error`, `attempt`, `recipient_id`, `type`, `payload` | [`delivery.dead.v1`](../contracts/events/delivery.dead.v1.schema.json) |
| `audit.events` | `intake-api` (nga outbox), `preference-router`, `channel-workers` | `dlq-audit` | `delivery_id?`, `state` (`ACCEPTED\|ROUTED\|SENDING\|SENT\|RETRY\|DEAD`), `detail` | [`audit.events.v1`](../contracts/events/audit.events.v1.schema.json) |
| `delivery.retry` (ZSET, **F5**) | `channel-workers` | `channel-workers` (planifikuesi, çdo 1 s) | `delivery_id`, `attempt`, `run_at` (score) | — |

`event_id` është deterministik (p.sh. `{delivery_id}:SENT:{attempt}`), që një ripublikim pas rrëzimi të ketë të njëjtin çelës dhe konsumuesi ta njohë si dublikatë.

Asnjë ngjarje nuk mban email, numër telefoni ose token push — vetëm `recipient_id`. `channel-workers` e zgjidh adresën vetë, në momentin e dërgimit.

## Diagrami i sekuencës

```mermaid
sequenceDiagram
  actor U as Klienti
  participant I as intake-api
  participant R as preference-router
  participant W as channel-workers
  participant P as Ofruesi SMS
  participant D as dlq-audit
  actor O as Operatori

  U->>I: POST /v1/notifications (Idempotency-Key)
  I->>I: kërkesa + outbox në një transaksion
  I-->>U: 202 Accepted (notification_id)
  I-)R: notifications.accepted (nga outbox)
  R->>R: preferencat → kanalet [sms, email]
  R-)W: delivery.sms, delivery.email
  W->>W: INSERT delivery_ledger ON CONFLICT DO NOTHING
  W->>P: dërgo (timeout 3 s)
  alt sukses
    P-->>W: 200
    W-)D: audit.events (SENT)
  else dështim i përkohshëm, afati lejon
    P--xW: timeout / 5xx
    W->>W: delivery.retry (backoff + jitter)
  else afati kaloi ose breaker hapur
    W-)D: delivery.dead (reason)
  end
  O->>D: POST /v1/dlq/{delivery_id}/redrive
  D->>W: GET /v1/delivery-ledger/{delivery_id} (500 ms)
  W-->>D: state = FAILED
  D-)W: delivery.sms (deadline_at = now + 60 s)
  D-->>O: 202 REDRIVING
```

## Kur bie një shërbim: çka sheh përdoruesi

- **`intake-api`**: aplikacioni klient merr `503` ose nuk lidhet; përdoruesi i tij sheh p.sh. "Nuk e dërguam dot kodin, provo sërish" dhe aplikacioni riprovon me të njëjtin `Idempotency-Key`, pa rrezik dyfishimi.
- **`preference-router`**: klienti merr ende `202`, por marrësi nuk merr asgjë derisa router-i të kthehet; njoftimet presin në `notifications.accepted`. Nëse rënia zgjat përtej afatit (55 s), ato përfundojnë në DLQ me `reason=deadline` dhe operatori i sheh atje.
- **`channel-workers`**: si më lart — `202` vazhdon, por asnjë email/SMS/push nuk del; detyrat presin në `delivery.*`. Operatori nuk sheh `/v1/providers/status` dhe riderdhja kthen `503`.
- **`dlq-audit`**: marrësit nuk vënë re asgjë — dërgimi vazhdon normalisht. Vetëm operatori nuk sheh DLQ-në dhe auditimin; ngjarjet presin në stream dhe përpunohen kur shërbimi kthehet.

## Outbox dhe idempotenca

- Outbox te: **`intake-api`**. Të dhënat dhe rreshti i outbox shkruhen në një transaksion; relay-i publikon rreshtat me `published_at IS NULL`.
- Dedup te: **`channel-workers`** dhe **`dlq-audit`**. Efekti dhe `event_id` ruhen në një transaksion; ack vetëm pas commit.
  - `channel-workers`: `delivery_ledger` me çelës unik `(notification_id, channel)` luan rolin e `processed_events` dhe rezervohet **para** thirrjes te ofruesi (ADR-002).
  - `dlq-audit`: `processed_events` për `audit.events`; `dead_letters` ka `delivery_id` si çelës primar.
  - `preference-router` nuk mban `processed_events`: publikon fan-out-in, pastaj jep `XACK`. Nëse rrëzohet në mes, e përsërit fan-out-in dhe libri te `channel-workers` i ndalon dyfishimet.

```sql
CREATE TABLE outbox (
  id           uuid PRIMARY KEY,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE TABLE processed_events (
  event_id     text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
-- konsumuesi: INSERT INTO processed_events(event_id) VALUES ($1) ON CONFLICT DO NOTHING;
-- 0 rreshta = dublikatë: kalo dhe jep ack.
```

Kodi: outbox-i te [`services/intake-api/server.js`](../services/intake-api/server.js) (`acceptNotification`, `relayOnce`), libri te [`services/channel-workers/server.js`](../services/channel-workers/server.js) (`claim`), `processed_events` te [`services/dlq-audit/server.js`](../services/dlq-audit/server.js) (`onEvent`).

## Contract tests

`npm test` (pa Docker, pa varësi) kontrollon dy kontrata:

- **Ngjarjet:** çdo ngjarje që ndërtojnë prodhuesit kalon skemën te `contracts/events/`, dhe konsumuesit pranojnë shembullin e skemës dhe refuzojnë ngjarje pa fushat e detyrueshme — [`tests/contract/events.contract.test.js`](../tests/contract/events.contract.test.js).
- **Thirrja sinkrone** `GET /v1/delivery-ledger/{id}`: `channel-workers` kthen fushat `required` dhe vlerat `enum` të `DeliveryEntry` nga OpenAPI, `dlq-audit` i pranon, dhe klienti ndalet pas 3 × 500 ms — [`tests/contract/delivery-ledger.contract.test.js`](../tests/contract/delivery-ledger.contract.test.js).

## Gjendja në F2

| Pjesa | F2 | Më vonë |
|---|---|---|
| Broker | Redis Streams 7.4 me AOF, grupe konsumatorësh, `XAUTOCLAIM` | — |
| Outbox | `intake-api`, relay çdo 500 ms me `FOR UPDATE SKIP LOCKED` | Pastrimi i rreshtave të publikuar (F5) |
| Konsumues idempotentë | `channel-workers` (libri), `dlq-audit` (`processed_events`) | — |
| Thirrja sinkrone | `dlq-audit` → `channel-workers`, 500 ms × 3 | — |
| Retry | Çdo 5 s me `XAUTOCLAIM`, i kufizuar nga `deadline_at` | Backoff + jitter, breaker, rate limit (F5, ADR-003) |
| Ofruesit | `tools/fake-provider` (numëron thirrjet sipas `delivery_id`) | Ofrues të vërtetë |

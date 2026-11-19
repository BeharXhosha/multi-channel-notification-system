# ADR-006: Thirrje HTTP vetëm në skaje, ngjarje në Redis Streams për gjithçka pas pranimit

- **Statusi:** Pranuar
- **Data:** 2026-11-19

## Konteksti

Duhet të vendosim, për çdo çift shërbimesh, nëse flasin me thirrje (pret përgjigjen) apo me ngjarje (nuk pret). Dy kufizime na detyrojnë:

1. **SLO-3**: `POST /v1/notifications` duhet p95 ≤ 200 ms dhe ≥ 99,95 % disponueshmëri. Thirrja te ofruesi ka timeout 3 000 ms dhe ofruesi SMS mund të bjerë — pranimi nuk guxon të varet prej tij.
2. **SLO-4**: fushata 10x (500 njoftime/s, ~750 dërgime/s) duhet absorbuar pa humbur asgjë; punëtorët duhet të shkallëzohen sipas radhës, jo sipas kërkesave hyrëse.

Broker-i (Redis Streams) është zgjedhur te ADR-001; këtu vendoset **ku** përdoret ai dhe ku HTTP.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Zinxhir sinkron HTTP: `intake-api` → `preference-router` → `channel-workers` → ofruesi | Latenca e pranimit do të përfshinte timeout-in e ofruesit (deri në 3 000 ms ≫ 200 ms të SLO-3). Kur SMS bie 30 s, `intake-api` do të kthente 5xx për të gjithë klientët — dështim kaskadë |
| `intake-api` pyet `preference-router` me HTTP (`/v1/routes/resolve`) para `202` | Shton ~1 hop + varësi të disponueshmërisë: 99,95 % × 99,95 % ≈ 99,9 % < SLO-3. Klienti nuk ka nevojë t'i dijë kanalet për të marrë `202` |
| `dlq-audit` lexon `delivery_ledger` drejtpërdrejt nga baza e `channel-workers` | Shkel pronësinë e të dhënave (asnjë shërbim nuk lexon bazën e tjetrit) |
| Riderdhja si ngjarje pyetje/përgjigje (request/reply mbi stream) | Operatori pret përgjigjen *tani*; request/reply mbi stream shton korrelacion dhe timeout pa përfitim |

## Vendimi

- **Thirrje HTTP** vetëm aty ku dikush pret përgjigjen tani:
  - Klienti → `intake-api` (`POST /v1/notifications`, timeout 2 000 ms te klienti, `Idempotency-Key` i detyrueshëm).
  - `channel-workers` → ofruesi (timeout 3 000 ms, breaker për ofrues — ADR-003).
  - `dlq-audit` → `channel-workers` (`GET /v1/delivery-ledger/{id}`, timeout 500 ms, 2 riprovime) para riderdhjes, që të mos riderdhet diçka tashmë `SENT`.
- **Ngjarje** për gjithçka pas `202`: `notifications.accepted`, `delivery.<channel>`, `delivery.dead`, `audit.events`, at-least-once.
- `intake-api` publikon me **outbox** (kërkesa + outbox në një transaksion). Konsumuesit janë idempotentë: `delivery_ledger` te `channel-workers` (ADR-002), `processed_events` te `dlq-audit`.

Harta e plotë e lidhjeve është te [`docs/communication.md`](../communication.md).

## Pasojat

- (+) Pranimi bën vetëm një transaksion lokal → SLO-3 arrihet edhe kur ofruesi SMS ose `channel-workers` janë poshtë.
- (+) Rënia e `preference-router`, `channel-workers` ose `dlq-audit` nuk humb njoftime; ato presin në stream.
- (−) **Konsistencë e vonuar**: klienti merr `202`, jo rezultatin e dërgimit. Statusin e sheh vetëm te auditimi.
- (−) Paguajmë outbox + relay, dedup te çdo konsumues dhe monitorim të `stream_lag_seconds`.
- (−) Rënia e gjatë e router-it ose punëtorëve (> 55 s) i çon njoftimet në DLQ me `reason=deadline` — të pa-humbura, por të vonuara.
- **Kur do ta ndryshonim:** nëse klientët kërkojnë konfirmim sinkron të dërgimit (p.sh. OTP ku "u dërgua" duhet në përgjigje), shtojmë një endpoint statusi ose webhook, jo zinxhir sinkron. Nëse `stream_lag_seconds` p99 kalon 10 s në fushatë edhe me më shumë punëtorë, rishqyrtojmë broker-in (ADR-001).

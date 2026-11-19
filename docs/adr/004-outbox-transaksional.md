# ADR-004: Outbox transaksional te intake-api

- **Statusi:** Pranuar
- **Data:** 2026-11-19

## Konteksti

Pas `202 Accepted` klienti beson se njoftimi nuk humbet. `intake-api` duhet të bëjë dy gjëra: të ruajë kërkesën në Postgres dhe të publikojë `notifications.accepted` në Redis. Këto janë dy sisteme të ndryshme, pa transaksion të përbashkët. Nëse procesi rrëzohet **pas** `COMMIT` në DB dhe **para** `XADD` në Redis, kërkesa ekziston por ngjarja jo — njoftimi humbet në heshtje. Nëse publikojmë **para** commit-it, mund të dërgojmë njoftim për një kërkesë që u kthye prapa (rollback).

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Shkruaj në DB, pastaj `XADD` në të njëjtin handler | Rrëzimi mes dy hapave humb ngjarjen; Redis poshtë → `POST` dështon ose humb |
| `XADD` së pari, pastaj DB | Ngjarje "fantazmë" kur commit-i dështon; router-i dërgon diçka që nuk ekziston |
| Two-phase commit (XA) | Redis nuk e mbështet; edhe nëse do, kompleksitet dhe latencë që shkelin SLO-3 |
| Change Data Capture (Debezium) | E saktë, por shton Kafka Connect + Debezium — shumë infrastrukturë për 4 shërbime |

## Vendimi

- `POST /v1/notifications` shkruan në **një transaksion**: `notification_requests`, `idempotency_keys` dhe rreshtat e `outbox` (`notifications.accepted` dhe `audit.events` me `ACCEPTED`).
- Një **relay** brenda `intake-api` lexon çdo 500 ms `SELECT … WHERE published_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`, bën `XADD` për secilin dhe vendos `published_at = now()` në të njëjtin transaksion leximi.
- `event_id` i ngjarjes = `outbox.id`. Nëse relay-i rrëzohet pas `XADD` dhe para `UPDATE`, ngjarja publikohet sërish me **të njëjtin** `event_id` — konsumuesit janë idempotentë (ADR-002), kështu që kjo është e sigurt.

## Pasojat

- (+) Asnjë ngjarje e humbur pas `202`, edhe kur Redis është poshtë: rreshtat presin në outbox dhe dalin kur Redis kthehet.
- (+) `POST` nuk varet nga Redis → SLO-3 mbahet edhe gjatë rënies së broker-it.
- (−) Vonesë shtesë deri në ~500 ms (intervali i relay-it) para se router-i ta shohë njoftimin.
- (−) Publikim "të paktën një herë": dublikatet janë të mundshme dhe duhen trajtuar te konsumuesit.
- (−) Tabela `outbox` rritet; rreshtat e publikuar duhen pastruar periodikisht (F5).
- **Kur do ta ndryshonim:** nëse relay-i bëhet fyti i ngushtë në fushatë (outbox lag p99 > 2 s), kalojmë te CDC ose te disa relay-e me ndarje sipas `id`.

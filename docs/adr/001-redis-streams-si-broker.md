# ADR-001: Redis Streams si broker mesazhesh

- **Statusi:** Pranuar
- **Data:** 2026-11-17

## Konteksti

Sistemi ka nevojë për fan-out në disa kanale, shkëputje të pranimit nga dërgimi dhe absorbim të një fushate 10x (≈ 750 dërgime/s). Duhet: grupe konsumatorësh (shkallëzim horizontal), ack për mesazh dhe rikuperim i mesazheve të pambaruara (`XAUTOCLAIM`). Skuadra është e vogël dhe infrastruktura duhet të niset lokalisht me një komandë.

## Vendimi

Përdorim **Redis Streams** me grupe konsumatorësh: `notifications.accepted` për hyrjen, `delivery.email|sms|push` për fan-out dhe `delivery.dead + audit.events` për DLQ dhe auditim. Retry me vonesë realizohet me **sorted set** (`delivery.retry`, score = timestamp i ekzekutimit) që një planifikues e kthen në stream-in e kanalit sipas afatit.

## Alternativat

| Alternativa | Pse jo |
|---|---|
| Kafka | Më e fuqishme për ruajtje dhe rishikim historiku, por e rëndë për t'u operuar; nuk niset thjesht lokalisht |
| RabbitMQ | Mbështet vonesa dhe DLX natyrshëm, por modeli exchange/queue shton kompleksitet; rishikimi i historikut nuk është i natyrshëm |
| AWS SQS / SNS | Menaxhuar dhe i thjeshtë, por lidh infrastrukturën me një cloud; nuk rrjedh lokalisht pa emulator |
| Postgres si radhë (`SKIP LOCKED`) | Pa varësi të re, por ngarkon DB-në në fushata dhe nuk ka fan-out të natyrshëm |

## Pasojat

- (+) Një varësi e vetme dhe e lehtë; grupe konsumatorësh, `XACK`, `XAUTOCLAIM` për mesazhe të ngelura.
- (+) Latencë e ulët — e favorshme për afatin 60 s të SLO-1.
- (−) **Nuk ka vonesë të integruar**: duhet sorted set + planifikues për backoff — kompleksitet i shtuar.
- (−) Qëndrueshmëria varet nga AOF/replikim; e zbusim me **Outbox** (ADR-004) — mesazhet e pranuara rikrijohen nga Postgres pas rrëzimit.
- (−) Streams kufizohen nga memoria: nevojitet `MAXLEN` dhe monitorim i `stream_lag_seconds`.

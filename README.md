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
bash scripts/dev.sh
bash kontrolli/check-f1.sh
```

Kërkon **Node 22+**. `dev.sh` nis 4 shërbimet te portat 8081–8084. `check-f1.sh` i nis vetë, kontrollon dorëzimin dhe i ndalon.

## Shërbimet

| Shërbimi | Porta | Roli | Zotëron të dhënat |
|---|---|---|---|
| `intake-api` | 8081 | Pranon kërkesat, idempotencë, outbox | kërkesat, çelësat idempotencës, outbox |
| `preference-router` | 8082 | Preferencat e marrësit, routing, fan-out | preferencat, rregullat e routing |
| `channel-workers` | 8083 | Punëtorët email/SMS/push, retry, breaker, rate limit | libri i dërgimeve, gjendja e breaker-it |
| `dlq-audit` | 8084 | DLQ, riderdhje, auditim | letrat e vdekura, regjistri i auditimit |

## Dokumentet

- [`docs/architecture.md`](docs/architecture.md) — C4 niveli 1 dhe 2, pronësia e të dhënave
- [`docs/communication.md`](docs/communication.md) — harta e komunikimit: thirrje vs ngjarje, timeout, retry, idempotenca
- [`docs/slo.md`](docs/slo.md) — SLO-të me numra dhe si matën
- [`docs/adr/`](docs/adr/) — vendimet e arkitekturës (5 ADR)
- [`docs/risks.md`](docs/risks.md) — rreziqet (9 rreziqe)
- [`contracts/`](contracts/) — OpenAPI për çdo shërbim
- [`AGENTS.md`](AGENTS.md) — rregullat për agjentin e kodimit
- [`docs/journal/f1.md`](docs/journal/f1.md) — ditari i inxhinierit

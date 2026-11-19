# ADR-007: Dy varësitë e para të jashtme — `pg` dhe `ioredis`

- **Statusi:** Pranuar
- **Data:** 2026-11-19

## Konteksti

`AGENTS.md` kërkon kod pa varësi të jashtme "deri sa një ADR të vendosë ndryshe". F2 kërkon Postgres (outbox në transaksion, ADR-004) dhe Redis Streams (ADR-001). Node 22 nuk ka klient për asnjërin.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Klient i shkruar vetë për protokollin e Postgres dhe RESP | Protokolli i Postgres (autentikim SCRAM, tipe, transaksione) është i madh; gabimet aty janë të vështira për t'u gjetur dhe nuk janë qëllimi i lëndës |
| `node:sqlite` në vend të Postgres | Pa varësi, por një skedar SQLite nuk ndahet mes disa instancave të `channel-workers` — shkel shkallëzimin horizontal të SLO-4 |
| ORM (Prisma, TypeORM) | Shumë varësi dhe magji; na duhen vetëm SQL dhe transaksione të qarta |
| `redis` (node-redis) | I mirë, por komandat e stream-eve (`XAUTOCLAIM`) kërkojnë `sendCommand` të papërpunuar; `ioredis` i ka të gatshme dhe rilidhet vetë |

## Vendimi

- Lejohen vetëm **`pg`** (Postgres) dhe **`ioredis`** (Redis), dhe vetëm te shërbimet që i përdorin.
- Versionet fiksohen me `package-lock.json`; Dockerfile përdor `npm ci --omit=dev`.
- Testet përdorin `node:test` (pa varësi).
- Çdo varësi tjetër kërkon ADR të ri.

## Pasojat

- (+) SQL i qartë me `BEGIN/COMMIT`, i lehtë për t'u shpjeguar në mbrojtje.
- (+) `ioredis` rilidhet automatikisht kur Redis rinis — e nevojshme për demonstrimin "ndal broker-in, asgjë nuk humbet".
- (−) Para nisjes lokale pa Docker duhet `npm install` në çdo shërbim.
- (−) Sipërfaqe sulmi dhe përditësime sigurie për t'u ndjekur (skanim në F6).

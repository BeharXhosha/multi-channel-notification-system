# ADR-002: "Asnjë dyfishim" me at-least-once dhe libër dërgimesh

- **Statusi:** Pranuar
- **Data:** 2026-11-17

## Konteksti

SLO-2 kërkon 0 dyfishime në 1 000 ridërgime të injektuara. Dyfishimet mund të vijnë nga: klienti që ridërgon kërkesën, stream-i që ridorëzon mesazhin (punëtori vdes para `XACK`), riprovimet ku ofruesi tashmë e kishte dërguar. **Exactly-once mes brokerit dhe ofruesit të jashtëm nuk ekziston** si primitiv; mund ta arrijmë si efekt: at-least-once + idempotencë e marrësit.

## Vendimi

Tre mbrojtje në seri:

1. **Në hyrje (`intake-api`)**: `Idempotency-Key` i detyrueshëm. Çelës i njëjtë + trup i njëjtë → kthehet përgjigjja e parë (`200`); çelës i njëjtë + trup tjetër → `409`.
2. **Para dërgimit (`channel-workers`)**: libri `delivery_ledger` me çelës unik `(notification_id, channel)`. `INSERT … ON CONFLICT DO NOTHING` rezervon dërgimin. Gjendjet: `SENDING → SENT | FAILED`. Nëse rreshti ekziston si `SENT`, mesazhi hidhet (numërohet `duplicate_suppressed_total`).
3. **Te ofruesi**: i kalojmë çelësin tonë si idempotency key / client reference kur ofruesi e mbështet. Rresht `SENDING` i ngelur (punëtori vdiq) nuk ridërgohet verbërisht — pyesim fillimisht ofruesin; vetëm nëse nuk njihet, ridërgojmë.

## Alternativat

| Alternativa | Pse jo |
|---|---|
| Exactly-once me transaksione Kafka | Mbulon vetëm mes brokerit; thirrja HTTP te ofruesi del jashtë garancisë |
| At-most-once (pa riprovim) | Zero dyfishime, por humbasim njoftime — shkel SLO-1 |
| Dedup vetëm në memorie | Humbet pas rinisjes; nuk punon me shumë punëtorë paralel |
| Dedup vetëm në hyrje | Nuk mbron nga ridorëzimi i brokerit as nga riprovimi pas timeout-it |

## Pasojat

- (+) Mbrojtje e shtresëzuar; SLO-2 testohet me `chaos/redeliver.sh` (1 000 ridërgime).
- (+) Çelësi `(notification_id, channel)` bën që fan-out i të njëjtit njoftim në kanale të ndryshme të mos konsiderohet dyfishim.
- (−) Një `INSERT` shtesë para çdo dërgimi (latencë ~ms) dhe tabelë që rritet — nevojitet TTL/arkivim.
- (−) Dritare paqartësie: nëse ofruesi nuk mbështet idempotencë dhe nuk lejon kërkim sipas referencës, `SENDING` ngelur mund të sjellë ose humbje ose dyfishim. Zgjedhim **DLQ për shqyrtim njerëzor**, jo ridërgim verbër.

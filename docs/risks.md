# Rreziqet

Gjasa dhe pasoja: **E ulët / Mesme / E lartë**. Rreziqet janë renditur sipas ekspozimit (gjasa × pasoja).

| ID | Rreziku | Gjasa | Pasoja | Masa |
|---|---|---|---|---|
| R-01 | **Dyfishim:** punëtori dërgon te ofruesi dhe vdes para `XACK`/shënimit `SENT`; mesazhi ridorëzohet dhe dërgohet përsëri | Mesme | E lartë (shkel SLO-2, përvojë e keqe) | Libri `delivery_ledger` me çelës unik `(notification_id, channel)` para dërgimit; idempotency key te ofruesi; rindërtim i `SENDING` ngelur (ADR-002); test `chaos/redeliver.sh` |
| R-02 | **Ofruesi SMS bie ose ngadalësohet**; punëtorët ngopen duke pritur timeout | E lartë | E lartë (SLO-1 për SMS; efekt kaskadë) | Circuit breaker për ofrues, fail-fast, stream-e të izoluara për kanal, DLQ ≤ 60 s (ADR-003) |
| R-03 | **Fushata 10x godet rate limit-in e ofruesit** ose lag stream-i; njoftime kalojnë afatin | E lartë | Mesme (DLQ, jo humbje, por SLO-1 matës) | Token bucket me pritje, `deadline → DLQ` me arsye, autoscaling sipas `stream_lag_seconds`, kuota me ofruesin, ndarje prioritetesh (OTP para marketingut) |
| R-04 | **Stuhi riprovimesh** kur breaker-i mbyllet; mijëra riprovime godasin ofruesin njëkohësisht | Mesme | Mesme (rihapje breaker, vonesë) | Jitter i plotë, sondë gjysmë-hapur (3 thirrje), rate limit aktiv edhe pas hapjes |
| R-05 | **Humbje stream-i** (Redis rinis pa persistencë); mesazhe të pranuara por jo të përpunuara | Mesme | E lartë (humbje pas `202`) | Outbox në Postgres (ADR-004) rindërton stream; AOF aktiv; reconciler kontrollon `ACCEPTED` vs `TERMINAL` |
| R-06 | **Të dhëna personale në log/DLQ** (email, telefon) rrjedhin | Mesme | E lartë (privatësi, GDPR) | Log vetëm me `recipient_id`; payload i maskuar në DLQ; qasje e kufizuar te `dlq-audit`; rregull të detyrueshëm në AGENTS.md |
| R-07 | **DLQ rritet pa u vënë re**; njoftime humbasin në heshtje | Mesme | Mesme | Metrikë `dlq_depth` + alarm, TTL dhe raport ditor, endpoint riderdhje |
| R-08 | **Preferenca të vjetruara ose gabim** dërgojnë te kanal i çaktivizuar (opt-out i shkelur) | E ulët | E lartë (ligjor, besim) | Router zotëron preferencat si burim i vetëm; lexim me version; kontroll opt-out para çdo dërgimi |
| R-09 | **Kontrata prishet** mes shërbimeve (ndryshim skeme ngjarjeje pa njoftim) | Mesme | Mesme | `schema_version` në çdo ngjarje; OpenAPI si burim të vërtete; rregull te AGENTS.md për rritje versioni |

*Shënim: R-01 dhe R-02 lidhen drejtpërdrejt me SLO-1 dhe SLO-2; masat e tyre testohen në F2 me injektim dështimesh.*

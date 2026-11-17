# SLO-të — Objektivat e Nivelit të Shërbimit

Katër objektiva me numra. SLI-të matën nga metrika Prometheus që çdo shërbim i ekspozon në `/metrics` (nga F2). Në F1 janë dizajnuar; këtu përcaktohet **si** do t'i masim.

**Supozimet e ngarkesës**: baza 50 njoftime/s; fushata 10x = 500 njoftime/s për 60 s = 30 000 njoftime; mesatarisht 1,5 kanale/njoftim = ~45 000 dërgime.

---

## SLO-1 · Koha deri në gjendje përfundimtare ≤ 60 s

| | |
|---|---|
| **Objektivi** | 99,9 % e njoftimeve arrijnë `SENT` **ose** DLQ brenda **≤ 60 s** nga `accepted_at` |
| **SLI** | `e_mira / e_gjithë`: njoftime me `terminal_at − accepted_at ≤ 60 s` / njoftime të pranuara |
| **Si matet** | Histogram `notification_terminal_seconds{outcome="sent|dlq", channel}` i regjistruar nga `dlq-audit`. Kontroll kryq: reconciler krahason `ACCEPTED` në `intake-api` me `TERMINAL` në `dlq-audit`; çdo njoftim pa gjendje përfundimtare pas 60 s = rresht i keq |
| **Dritarja** | 30 ditë rrëshqitëse; buxhet gabimi = 0,1 % (≈ 30 njoftime / 30 000) |
| **Alarmi** | Burn rate > 14x për 5 min → faqe; > 2x për 6 h → tiket |
| **Provë** | Test ngarkese `k6`: 10 000 njoftime + injektim dështimi (SMS bie 30 s); duhet ≥ 99,9 % terminal ≤ 60 s |

---

## SLO-2 · Zero dyfishime te marrësi

| | |
|---|---|
| **Objektivi** | **0** dyfishime te marrësi në **1 000 ridërgime të injektuara** |
| **SLI** | Numri i dërgimeve te ofruesi për të njëjtin `(notification_id, channel)` > 1 |
| **Si matet** | Ofruesi i rremë (fake provider) regjistron çdo thirrje me çelës `(notification_id, channel)`. Skripti `chaos/redeliver.sh` ridërgon 1 000 ngjarje tashmë të përpunuara. Kalon nëse `SELECT … HAVING count(*) > 1` kthen 0 rreshta |
| **Metrikë e vazhdueshme** | `duplicate_suppressed_total` (ridërgime të bllokuara nga libri) + `duplicate_sent_total` (duhet 0; alarm në > 0) |

---

## SLO-3 · Pranimi i kërkesës — latencë + disponueshmëri

| | |
|---|---|
| **Objektivi** | `POST /v1/notifications`: **p95 ≤ 200 ms** dhe disponueshmëri **≥ 99,95 %** (jo-5xx) |
| **SLI** | p95 i `http_request_duration_seconds{route="/v1/notifications"}`; raporti `2xx+4xx / të gjitha` |
| **Si matet** | Metrika nga middleware i `intake-api`; sondë e jashtme çdo 15 s te `/health` dhe `POST` sintetik |
| **Dritarja** | 30 ditë; buxhet = 21,6 min joproduktiv nga 30 ditë |
| **Pse 200 ms** | Pranimi bën vetëm një transaksion (kërkesa + outbox); dërgimi është asinkron |

---

## SLO-4 · Shkalla — fushata 10x në 1 minutë

| | |
|---|---|
| **Objektivi** | Gjatë fushatës 10x (500 njoftime/s × 60 s), **SLO-1 dhe SLO-3 vazhdojnë të plotësohen** |
| **SLI** | Të njëjtat SLI si SLO-1/SLO-3, llogaritur vetëm në dritaren e fushatës; plus `stream_lag_seconds` |
| **Si matet** | Test ngarkese: 30 000 njoftime në 60 s; vëzhgojmë 99,9 % terminal ≤ 60 s. Kriter ndihmës: `stream_lag_seconds` p99 ≤ 10 s |
| **Mekanizmi** | Pranim i shpejtë, stream-e të ndara për kanal, punëtorë që shkallëzohen sipas `stream_lag_seconds` |

---

## Lidhja me dështimin e ofruesit

Kur ofruesi SMS bie: breaker-i hapet → riprovimet respektojnë afatin → njoftime të pa-dërgshme shkojnë në DLQ brenda 60 s → SLO-1 mbetet i plotësuar (përfundimtare = `SENT` ose DLQ). SLO-2 nuk rrezikohet sepse çdo riprovim kalon nga libri i dërgimeve.

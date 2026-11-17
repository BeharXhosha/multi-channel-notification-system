# ADR-003: Circuit breaker dhe rate limit për ofrues

- **Statusi:** Pranuar
- **Data:** 2026-11-17

## Konteksti

Sfida kryesore: "Ofruesi i SMS bie: circuit breaker dhe rate limit për ofrues." Kur SMS-i bie, punëtorët nuk duhet të ngopen duke pritur timeout prej 3 s — kjo do të bllokonte edhe email-in dhe push-in. Gjithashtu, ofruesit kanë kufij rate (p.sh. 100 SMS/s) që shkelen në fushatë 10x.

## Vendimi

**Breaker dhe rate limit janë për ofrues, jo globalë.** Çdo ofrues (email, SMS, push) ka instancë të pavarur.

**Circuit breaker** me tre gjendje:
- **Mbyllur** (normal): thirrjet kalojnë; numëron dështimet.
- **Hapur** (ofrues i dështuar): thirrjet dështojnë menjëherë (`OPEN_CIRCUIT`), pa pritur timeout. Hapet pas **5 dështimesh radhazi** ose **≥ 50 % dështime** në 10 s (min. 20 thirrje).
- **Gjysmë-hapur** (sondë): pas 15 s lejon **3 thirrje sondë**; nëse kalojnë → mbyllet; nëse dështojnë → hapet sërish.

**Rate limit** (token bucket për ofrues): me marrëveshje kuotash. Tepricat **presin** (jo hidhen), por nëse pritja do të kalonte `deadline_at` → DLQ me `reason=deadline`.

**Retry me backoff eksponencial + full jitter**: vonesa 1, 2, 4, 8, 16 s. Riprovim planifikohet vetëm nëse `now + vonesë + 3 s ≤ deadline_at`; përndryshe DLQ.

## Alternativat

| Alternativa | Pse jo |
|---|---|
| Breaker global (një për të gjithë) | Dështimi i SMS-it do të bllokonte edhe email-in dhe push-in |
| Vetëm timeout (pa breaker) | Çdo dërgim pret 3 s; punëtorët ngopen në fushatë; efekt kaskadë |
| Exponential backoff pa jitter | Stuhia e riprovimeve: të gjithë punëtorët godasin ofruesin njëkohësisht pas breaker |
| Hid tepricat (rate limit drop) | Humbasim njoftime; shkel SLO-1 |

## Pasojat

- (+) Dështimi i ofruesit SMS izoluar — email dhe push vazhdojnë normalisht.
- (+) Fail-fast: punëtorët nuk presin timeout kur breaker është hapur — throughput i ruajtur.
- (+) Retry me jitter shpërndan ngarkesën kur breaker mbyllet.
- (−) Gjendja e breaker-it duhet të ndahet mes instancave (Redis ose DB) — kompleksitet operacional.
- (−) Parametrat (5 dështime, 50 %, 15 s, 3 sonda) janë empirikë; mund të kenë nevojë për rregullim pas testeve ngarkese.

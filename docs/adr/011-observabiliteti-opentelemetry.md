# ADR-011: Observabiliteti: OpenTelemetry (gjurmë), Prometheus + Grafana (metrika, alarme), trace_id në log

- **Statusi:** Pranuar
- **Data:** 2026-12-24
- **Plotëson:** ADR-007 (varësitë). ADR-007 mbetet në fuqi për gjithçka tjetër: lejohen `pg`, `ioredis` dhe, me këtë ADR, paketat `@opentelemetry/*` të listuara më poshtë.

## Konteksti

Deri në F4, kur diçka prishej, shihnim vetëm numra te `/health` dhe rreshta logu pa lidhje mes tyre. Një njoftim kalon nëpër
4 shërbime dhe 2 stream-e. Kur vonohet, nuk dinim **ku**. F5 kërkon: metrika RED për çdo shërbim, alarme, gjurmë që kalojnë
mes shërbimeve dhe një ID korrelacioni në çdo rresht logu. Kontrata jonë me veten (`docs/slo.md`) përmend tashmë metrikat
`notification_terminal_seconds`, `http_request_duration_seconds` dhe `duplicate_*`, por asnjëra nuk ekzistonte.

## Vendimi

1. **Gjurmët me OpenTelemetry SDK** në të katër shërbimet (`services/<emri>/tracing.js`, kopje identike, si `lifecycle.js`).
   - Auto-instrumentim për `http` (kërkesat hyrëse), `undici` (`fetch` dalës), `pg` dhe `ioredis`.
   - Konteksti kalon me **W3C `traceparent`**: në HTTP vetë; në Redis Streams si **fushë e mesazhit** (`traceparent`), jo brenda JSON-it të ngjarjes,
     që kontratat e ngjarjeve të mos ndryshojnë. `intake-api` e ruan në kolonën `outbox.traceparent`, që relay-i ta vazhdojë gjurmën.
   - Eksporti: OTLP/HTTP te **Jaeger all-in-one** (`jaegertracing/jaeger:2.20.0`) në compose, në grupe (BatchSpanProcessor), kurrë në rrugën e kërkesës.
     Pa `OTEL_EXPORTER_OTLP_ENDPOINT` (p.sh. në kind) span-et krijohen, por nuk dërgohen askund.
   - Paketat, me versione të fiksuara: `@opentelemetry/api` 1.10.0, `sdk-trace`, `core`, `resources`, `context-async-hooks` 3.2.0,
     `exporter-trace-otlp-http`, `instrumentation`, `instrumentation-http` 0.303.0, `instrumentation-undici` 0.37.0,
     `instrumentation-pg` 0.80.0, `instrumentation-ioredis` 0.75.0.
2. **Metrikat pa varësi** (`services/<emri>/metrics.js`, ~150 rreshta): Counter, Gauge, Histogram dhe `GET /metrics` në formatin tekst të Prometheus.
   Etiketat janë vetëm shabllonet e rrugëve, kanalet, gjendjet dhe arsyet, kurrë ID ose të dhëna personale.
3. **Prometheus** (`observability/prometheus.yml`, `rules.yml`) mbledh çdo 5 s. Alarmet lidhen me SLO-të dhe me rreziqet e F1.
   **Grafana** merr burimet dhe dashboard-in `observability/grafana/dashboards/red.json` nga provisioning, pa klikime.
4. **`trace_id` dhe `span_id` në çdo rresht logu** që shkruhet brenda një kërkese ose mesazhi; `x-trace-id` në çdo përgjigje HTTP.
   Rreshtat jashtë çdo kërkese (nisja, ndalja) kanë `"trace_id": null`.

## Alternativat

| Alternativa | Pse jo |
|---|---|
| Gjurmim "me dorë" (vetëm `traceparent` + log, pa SDK) | Pa span-e për pg/Redis/HTTP nuk shihet **ku** shkon koha; do të rishkruanim gjysmën e SDK-së |
| `@opentelemetry/sdk-node` + `auto-instrumentations-node` | ~200 paketa dhe instrumentime që nuk i përdorim. Zgjodhëm 11 paketat që na duhen (~28 MB `node_modules`) |
| `prom-client` për metrikat | Funksionon, por metrikat tona janë të thjeshta (3 lloje, pa pull të ndërlikuar). 150 rreshta të testuar janë më pak rrezik se një varësi më shumë |
| Metrikat me OpenTelemetry (OTLP → collector → Prometheus) | Një komponent më shumë (collector) vetëm për të marrë të njëjtin format tekst |
| `traceparent` brenda JSON-it të ngjarjes | Prish kontratat `contracts/events/*.v1` dhe përzien të dhënat me metadatat e transportit |
| Loki/ELK për log-et | Jashtë fushës së F5. `docker compose logs <shërbimi> \| grep <trace_id>` mjafton për 4 shërbime |

## Pasojat

- (+) Një `POST /v1/notifications` jep **një gjurmë** me ~90 span-e në 4 shërbime (intake → relay → router → workers → dlq-audit).
  Riprovimet me jitter mbeten në të njëjtën gjurmë.
- (+) Alarmet dhe dashboard-i testohen te `tests/contract/observability.contract.test.js`: çdo metrikë që përmendin duhet të ekzistojë në kod.
- (+) `scripts/smoke.sh` në CI kontrollon `x-trace-id` dhe `/metrics` pas çdo deploy-i.
- (−) Imazhet e shërbimeve u rritën me ~28 MB (`node_modules` e OpenTelemetry).
- (−) Ndryshimet "major" të OpenTelemetry thyejnë API-në pa paralajmërim. Me v3, `BatchSpanProcessor` merr `{ exporter }` në vend të
  `(exporter)`, dhe gabimi ishte i heshtur: 0 span-e në Jaeger. Prandaj versionet janë të fiksuara dhe çdo përditësim duhet provuar me Jaeger.
- (−) Jaeger ruan në memorie: gjurmët humbin kur ndalet. Mjafton për demo dhe për zhvillim, jo për prodhim.
- (−) Në kind (k8s/) nuk ka Jaeger/Prometheus. Shërbimet ekspozojnë `/metrics` dhe `trace_id`, por stack-u i observabilitetit vendoset vetëm në compose.

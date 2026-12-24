#!/usr/bin/env bash
# F5 · Rezilienca + observabiliteti (afati: e mërkurë, 23 dhjetor 2026, 23:59; tag: f5)
# Përdorimi: bash check-f5.sh [--build] [--cluster] [--strict]   (nga rrënja e repos, ose REPO=/rruga bash check-f5.sh)
. "$(dirname "$0")/_lib.sh"
echo "${C_B}F5 · Rezilienca + observabiliteti${C_Z}  (repo: $(pwd), tag: f5, afati: e mërkurë 23 dhjetor 2026, 23:59)"

hdr "F5 · Rezilienca në kod (timeout, retry, circuit breaker)"
code_has 'timeout|deadline|wait_for|AbortSignal|context\.WithTimeout' && ok "timeout në thirrjet dalëse" || bad "timeout në thirrjet dalëse (grep 'timeout')" "vendosni timeout në çdo thirrje HTTP/gRPC/DB te shërbimet tjera"
code_has 'retry|retries|tenacity|backoff|polly|resilience4j|attempt' && ok "retry me backoff" || bad "retry me backoff (grep 'retry'/'backoff')" "shtoni retry me backoff eksponencial (tenacity, polly, resilience4j ose vetë)"
code_has 'jitter|random\.(uniform|random|randint)|Math\.random|rand\.(Float|Int)|new Random|Random\(' && ok "jitter" || bad "jitter në backoff (grep 'jitter')" "shtoni një pjesë të rastësishme te koha e pritjes"
code_has 'breaker|circuit|opossum|gobreaker|hystrix|resilience4j|pybreaker|cockatiel' && ok "circuit breaker" || bad "circuit breaker (grep 'breaker'/'circuit')" "shtoni circuit breaker (pybreaker, opossum, polly, gobreaker ose vetë)"
code_has 'idempot|dedup|processed_|request[_-]?id' && ok "retry të sigurt: idempotencë/deduplikim" || bad "retry të sigurt: idempotencë (grep 'idempot'/'dedup')" "çelës idempotence ose deduplikim që retry të mos dyfishojë efektin"

hdr "F5 · Eksperimentet chaos (docs/chaos/*.md)"
R=$(list_files 'docs/chaos/*.md' | head -1)
if [ -z "$R" ]; then bad "docs/chaos/<data>-<emri>.md ekziston" "krijoni docs/chaos/<data>-<emri>.md: eksperimenti, hipoteza, para/pas me numra"
else
  ok "raporte chaos: $(list_files 'docs/chaos/*.md' | wc -l | tr -d ' ') ($R…)"
  for f in $(list_files 'docs/chaos/*.md'); do
    grep -qiE 'hipotez|hypothes' "$f" && ok "$f: ka hipotezë" || bad "$f: hipoteza" "shtoni seksionin 'Hipoteza': çfarë prisnit të ndodhte"
    { grep -qiE '\bpara\b|before|baseline' "$f" && grep -qiE '\bpas\b|after' "$f"; } && ok "$f: ka para/pas" || bad "$f: krahasimi para/pas" "shtoni rezultatet para dhe pas ndryshimit"
    [ "$(grep -cE '[0-9]+([.,][0-9]+)? ?(ms|%|s\b|req|rps|kërkes)' "$f")" -ge 2 ] && ok "$f: ka matje me njësi" || bad "$f: të paktën 2 matje me njësi (ms, %, req/s)" "shkruani numrat e matur me njësi"
  done
fi

hdr "F5 · Observabiliteti: Prometheus, alarme, Grafana"
O=""; for d in observability monitoring; do [ -d "$d" ] && O="$O $d"; done
if [ -z "$O" ]; then bad "dosja observability/ (ose monitoring/)" "krijoni observability/ me prometheus.yml, rules.yml dhe grafana/"
else
  ok "dosja:$O"
  P=$(first_file observability/prometheus.y*ml monitoring/prometheus.y*ml observability/*/prometheus.y*ml monitoring/*/prometheus.y*ml prometheus/prometheus.y*ml)
  [ -n "$P" ] && ok "konfigurim Prometheus: $P" || bad "prometheus.yml në observability/" "krijoni observability/prometheus.yml me scrape_configs"
  if [ -n "$P" ]; then
    grep -q 'scrape_configs' "$P" && ok "$P ka scrape_configs" || bad "$P pa scrape_configs" "shtoni scrape_configs me targets"
    for x in $(services); do grep -qi "$x" "$P" && ok "Prometheus mbledh $x" || bad "$x mungon te scrape targets" "shtoni job-in $x te $P"; done
  fi
  # shellcheck disable=SC2086
  grep -rIqE '^[ \t-]*alert:' $O --include='*.y*ml' 2>/dev/null && ok "rregulla alarmesh (alert:)" || bad "rregulla alarmesh Prometheus (alert:)" "krijoni observability/rules.yml me të paktën një alert: (p.sh. error rate, p95)"
  G=$(find $O -type f -name '*.json' 2>/dev/null | xargs -r grep -lE 'panels|"dashboard"' 2>/dev/null | head -1)
  if [ -z "$G" ]; then bad "dashboard Grafana JSON në observability/" "eksportoni dashboard-in në observability/grafana/dashboards/red.json"
  else
    ok "dashboard Grafana: $G"
    grep -q 'rate(' "$G" && ok "panel Rate (rate())" || bad "dashboard pa rate()" "shtoni panel për kërkesat/sekondë: rate(http_requests_total[1m])"
    grep -qiE '5\.\.|5xx|status=~|error|gabim' "$G" && ok "panel Errors" || bad "dashboard pa panel gabimesh" "shtoni panel për përqindjen e 5xx"
    grep -q 'histogram_quantile' "$G" && ok "panel Duration (histogram_quantile)" || bad "dashboard pa histogram_quantile" "shtoni panel p95 me histogram_quantile(0.95, …)"
  fi
fi
code_has '/metrics|prometheus|prom-client|micrometer|metrics' && ok "endpoint /metrics ose klient Prometheus në kod" || bad "asnjë /metrics ose klient Prometheus në kod" "ekspozoni /metrics (prometheus_client, prom-client, micrometer…)"
code_has 'histogram|buckets' && ok "histogram për kohëzgjatjen" || bad "histogram për kohëzgjatjen (p95 kërkon histogram)" "përdorni Histogram për kohëzgjatjen e kërkesave"

hdr "F5 · OpenTelemetry, Jaeger/OTLP, correlation id"
n=0; for x in $(services); do grep_any 'opentelemetry|otel' "services/$x" && n=$((n + 1)); done
if [ "$n" -ge 2 ]; then ok "OpenTelemetry në $n shërbime"
elif [ "$n" -eq 1 ]; then soft "OpenTelemetry vetëm në 1 shërbim (gjurmët duhen në të paktën 2)" "shtoni OpenTelemetry edhe te një shërbim tjetër"
else bad "OpenTelemetry (grep 'opentelemetry'/'otel') në shërbime" "shtoni SDK-në OpenTelemetry te shërbimet dhe eksportoni me OTLP"; fi
{ compose_grep 'jaeger|otlp|otel|tempo|zipkin' || grep_any 'jaeger|otlp|otel-collector|opentelemetry-collector|tempo|zipkin' $(k8s_dirs) observability monitoring; } \
  && ok "Jaeger/collector/OTLP në compose, k8s ose observability/" || bad "Jaeger ose OTLP collector në compose/k8s" "shtoni shërbimin jaegertracing/all-in-one ose otel-collector te compose"
code_has 'correlation|x-request-id|request_id|trace_id|traceparent|trace-id|traceId' && ok "correlation/trace id në kod" || bad "correlation ose trace id në kod/loge" "shtoni x-request-id ose trace_id në çdo rresht loge dhe kalojeni mes shërbimeve"
code_has 'json' && code_has 'logging|logger|log\.|console\.log|slog|zap|serilog|winston|pino' && ok "loge (me JSON)" || soft "loge të strukturuara (JSON)" "shkruani logjet në JSON me trace_id"

hdr "F5 · Dorëzimi"
chk_journal f5
tag_check f5
build_checks
cluster_checks
summary F5

#!/usr/bin/env bash
# Smoke test (F4): një rrugë e plotë e sistemit pas deploy-it. Exit 0 = gjithçka OK, exit 1 = diçka dështoi.
#
#   bash scripts/smoke.sh                       # Kubernetes (kind): intake-api :30081, dlq-audit :30084
#   INTAKE_URL=http://127.0.0.1:8081 DLQ_URL=http://127.0.0.1:8084 bash scripts/smoke.sh   # Docker Compose
#
# Çfarë kontrollon (prek të katër shërbimet, Postgres, Redis dhe ofruesin):
#   1. intake-api dhe dlq-audit: /health dhe /ready → 200
#   2. POST /v1/notifications (priority high) → 202 + notification_id
#   3. i njëjti Idempotency-Key përsëri → 200 me të njëjtin notification_id (pa dyfishim)
#   4. brenda SMOKE_TIMEOUT sekondash auditimi tregon ACCEPTED → ROUTED → SENT për çdo kanal (sms + email)
#   5. F5: përgjigjja ka x-trace-id, /metrics ekspozon RED dhe SLO-1 (notification_terminal_seconds)
set -uo pipefail

INTAKE_URL=${INTAKE_URL:-http://127.0.0.1:30081}
DLQ_URL=${DLQ_URL:-http://127.0.0.1:30084}
TIMEOUT=${SMOKE_TIMEOUT:-30}
KEY="smoke-$(date +%s)-$RANDOM"
BODY='{"app_id":"smoke","recipient_id":"smoke-user","type":"otp","priority":"high","payload":{"body":"Smoke test"}}'

FAILED=0
pass() { echo "  ✓ $*"; }
fail() { echo "  ✗ $*"; FAILED=1; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);console.log($1)}catch{console.log('')}})"; }

echo "Smoke test · intake-api $INTAKE_URL · dlq-audit $DLQ_URL"

# 1. Shërbimet përgjigjen (me disa riprovime: pas deploy-it Service-i mund të vonojë pak)
for url in "$INTAKE_URL" "$DLQ_URL"; do
  for path in /health /ready; do
    code=000
    for _ in $(seq 1 15); do
      code=$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$url$path") && [ "$code" = 200 ] && break
      sleep 2
    done
    [ "$code" = 200 ] && pass "$url$path → 200" || fail "$url$path → $code"
  done
done
[ "$FAILED" = 0 ] || { echo "SMOKE: DËSHTOI (shërbimet nuk përgjigjen)"; exit 1; }

# 2. Pranimi (-D: header-at ruhen për x-trace-id)
HDRS=$(mktemp)
resp=$(curl -s -m 5 -D "$HDRS" -w '\n%{http_code}' -X POST "$INTAKE_URL/v1/notifications" \
  -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d "$BODY")
code=$(echo "$resp" | tail -1)
ID=$(echo "$resp" | head -n -1 | json 'j.notification_id')
TRACE=$(tr -d '\r' < "$HDRS" | awk 'tolower($1)=="x-trace-id:" {print $2}')
rm -f "$HDRS"
if [ "$code" = 202 ] && [ -n "$ID" ]; then pass "POST /v1/notifications → 202 (notification_id $ID)"
else fail "POST /v1/notifications → $code"; echo "SMOKE: DËSHTOI"; exit 1; fi

# 3. Idempotenca
resp=$(curl -s -m 5 -w '\n%{http_code}' -X POST "$INTAKE_URL/v1/notifications" \
  -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d "$BODY")
code=$(echo "$resp" | tail -1)
ID2=$(echo "$resp" | head -n -1 | json 'j.notification_id')
[ "$code" = 200 ] && [ "$ID2" = "$ID" ] && pass "i njëjti Idempotency-Key → 200, i njëjti ID" || fail "idempotenca: HTTP $code, ID $ID2"

# 4. Rruga e plotë: ACCEPTED → ROUTED → SENT (sms + email) në auditim
states=""
for _ in $(seq 1 "$TIMEOUT"); do
  states=$(curl -s -m 3 "$DLQ_URL/v1/audit/notifications/$ID" | json 'j.events.map(e=>e.state+(e.delivery_id?":"+e.delivery_id.split(":")[1]:"")).join(" ")')
  case "$states" in *"SENT:sms"*"SENT:email"*|*"SENT:email"*"SENT:sms"*) break ;; esac
  sleep 1
done
echo "    auditimi: ${states:-(bosh)}"
case "$states" in *ACCEPTED*) pass "ACCEPTED (intake-api → outbox → Redis)" ;; *) fail "ACCEPTED mungon" ;; esac
case "$states" in *ROUTED*) pass "ROUTED (preference-router)" ;; *) fail "ROUTED mungon" ;; esac
case "$states" in *"SENT:sms"*) pass "SENT sms (channel-workers → ofruesi)" ;; *) fail "SENT sms mungon pas $TIMEOUT s" ;; esac
case "$states" in *"SENT:email"*) pass "SENT email" ;; *) fail "SENT email mungon pas $TIMEOUT s" ;; esac

# 5. Observabiliteti (F5): gjurma dhe metrikat
[ ${#TRACE} = 32 ] && pass "x-trace-id $TRACE (OpenTelemetry, e njëjta gjurmë në të katër shërbimet)" || fail "x-trace-id mungon"
metrics=$(curl -s -m 3 "$INTAKE_URL/metrics")
echo "$metrics" | grep -q '^http_requests_total{method="POST",route="/v1/notifications",status="202"}' \
  && pass "intake-api /metrics: http_requests_total (RED)" || fail "intake-api /metrics pa http_requests_total"
echo "$metrics" | grep -q '^http_request_duration_seconds_bucket{' && pass "intake-api /metrics: histogram i kohëzgjatjes" || fail "histogram mungon"
curl -s -m 3 "$DLQ_URL/metrics" | grep -q '^notification_terminal_seconds_count{outcome="sent"' \
  && pass "dlq-audit /metrics: notification_terminal_seconds (SLO-1)" || fail "dlq-audit /metrics pa notification_terminal_seconds"

if [ "$FAILED" = 0 ]; then echo "SMOKE: OK"; exit 0; else echo "SMOKE: DËSHTOI"; exit 1; fi

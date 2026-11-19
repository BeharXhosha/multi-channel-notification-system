#!/usr/bin/env bash
# Video, pjesa 1: i njëjti mesazh dy herë → një efekt.
# (a) HTTP: i njëjti Idempotency-Key dy herë → një rresht, një njoftim.
# (b) Broker: e njëjta ngjarje delivery.email futet dy herë në stream → ofruesi thirret një herë.
# Kërkon: docker compose up -d
set -euo pipefail
cd "$(dirname "$0")/../.."
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
pause() { echo; read -r -p "   [Enter për të vazhduar] " _ || true; echo; }

KEY="video-$(date +%s)"
BODY='{"app_id":"app-123","recipient_id":"user-456","type":"promo","payload":{"body":"Oferta e javës"}}'
curl -s -X POST localhost:8090/admin/reset >/dev/null

echo "== (a) POST dy herë me Idempotency-Key: $KEY"
curl -s -w '   -> HTTP %{http_code}\n' -X POST localhost:8081/v1/notifications -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d "$BODY"
curl -s -w '   -> HTTP %{http_code}\n' -X POST localhost:8081/v1/notifications -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d "$BODY"
sleep 3
echo "   rreshta te intake (notification_requests me këtë çelës):"
docker compose exec -T postgres psql -U intake -d intake -tAc \
  "select count(*) from notification_requests r join idempotency_keys k using (notification_id) where k.key = '$KEY'"
ID=$(docker compose exec -T postgres psql -U intake -d intake -tAc "select notification_id from idempotency_keys where key = '$KEY'" | tr -d '\r')
pause

echo "== (b) E njëjta ngjarje delivery.email dy herë në Redis (si ridorëzim nga broker-i)"
echo "   ofruesi para: $(curl -s localhost:8090/admin/sent | json 'j.by_delivery["'"$ID"':email"]') thirrje për $ID:email"
docker compose exec -T -e LAST=1 -e TIMES=2 channel-workers node - < chaos/redeliver.js
sleep 4
echo "   ofruesi pas:  $(curl -s localhost:8090/admin/sent | json 'j.by_delivery["'"$ID"':email"]') thirrje për $ID:email"
echo "   libri:        $(curl -s localhost:8083/health | json '"duplicate_suppressed = "+j.stats.duplicate_suppressed')"
echo "   logu i channel-workers:"
docker compose logs channel-workers --no-log-prefix --since 10s 2>/dev/null | grep duplicate_suppressed | tail -2 | cut -c1-160

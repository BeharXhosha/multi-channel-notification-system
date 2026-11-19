#!/usr/bin/env bash
# Video, pjesa 2: ndal konsumuesin, dërgo mesazhe, rinise → asgjë nuk humbet.
# Konsumuesi: channel-workers (lexon delivery.email/sms/push). Parazgjedhje: 10 njoftime × 2 kanale = 20 dërgime.
# Kërkon: docker compose up -d
set -euo pipefail
cd "$(dirname "$0")/../.."
N=${N:-10}
SVC=${SVC:-channel-workers}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
pause() { echo; read -r -p "   [Enter për të vazhduar] " _ || true; echo; }
lag() { docker compose exec -T redis redis-cli XINFO GROUPS "$1" | awk 'p{print;exit} /^lag$/{p=1}'; }

curl -s -X POST localhost:8090/admin/reset >/dev/null

echo "== Ndal $SVC"
docker compose stop "$SVC"
pause

echo "== Dërgoj $N njoftime (klienti merr 202 edhe pse konsumuesi është poshtë)"
for i in $(seq 1 "$N"); do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:8081/v1/notifications -H 'content-type: application/json' \
    -H "Idempotency-Key: down-$(date +%s%N)-$i" \
    -d "{\"app_id\":\"app-123\",\"recipient_id\":\"user-$i\",\"type\":\"promo\",\"payload\":{\"body\":\"mesazhi $i\"}}"
done
echo; sleep 3
echo "   te ofruesi: $(curl -s localhost:8090/admin/sent | json 'j.unique_deliveries') dërgime"
echo "   në pritje në Redis: delivery.email lag=$(lag delivery.email), delivery.push lag=$(lag delivery.push)"
pause

echo "== Rinis $SVC"
docker compose start "$SVC"
for _ in $(seq 1 30); do
  u=$(curl -s localhost:8090/admin/sent | json 'j.unique_deliveries')
  [ "$u" -ge $((N * 2)) ] && break; sleep 1
done
echo "   te ofruesi: $(curl -s localhost:8090/admin/sent | json '"unike "+j.unique_deliveries+", dyfishime "+j.duplicates') (pritej $((N * 2)))"
echo "   në pritje në Redis: delivery.email lag=$(lag delivery.email), delivery.push lag=$(lag delivery.push)"

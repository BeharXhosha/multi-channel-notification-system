#!/usr/bin/env bash
# Video (opsionale): outbox-i. Broker-i (Redis) bie, intake-api vazhdon të pranojë (202);
# ngjarjet presin te tabela outbox dhe publikohen kur Redis kthehet — asgjë nuk humbet.
# Kërkon: docker compose up -d
set -euo pipefail
cd "$(dirname "$0")/../.."
N=${N:-5}
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
pause() { echo; read -r -p "   [Enter për të vazhduar] " _ || true; echo; }
pending() { curl -s localhost:8081/health | json 'j.outbox_pending'; }

curl -s -X POST localhost:8090/admin/reset >/dev/null
echo "== Ndal Redis (broker-in)"
docker compose stop redis
pause

echo "== Dërgoj $N njoftime"
for i in $(seq 1 "$N"); do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:8081/v1/notifications -H 'content-type: application/json' \
    -H "Idempotency-Key: outbox-$(date +%s%N)-$i" \
    -d "{\"app_id\":\"app-123\",\"recipient_id\":\"user-$i\",\"type\":\"promo\",\"payload\":{\"body\":\"outbox $i\"}}"
done
echo; sleep 2
echo "   rreshta të papublikuar te outbox: $(pending)"
docker compose exec -T postgres psql -U intake -d intake -c \
  "select topic, count(*) from outbox where published_at is null group by topic"
pause

echo "== Rinis Redis"
docker compose start redis
for _ in $(seq 1 30); do [ "$(pending)" = 0 ] && break; sleep 1; done
sleep 3
echo "   rreshta të papublikuar te outbox: $(pending)"
echo "   te ofruesi: $(curl -s localhost:8090/admin/sent | json '"unike "+j.unique_deliveries+", dyfishime "+j.duplicates') (pritej $((N * 2)))"

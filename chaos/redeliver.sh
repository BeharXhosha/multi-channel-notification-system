#!/usr/bin/env bash
# SLO-2: 1 000 ridërgime të injektuara → 0 dyfishime te marrësi.
# Përdorimi: bash chaos/redeliver.sh            (me librin, si në prodhim)
#            bash chaos/redeliver.sh --no-dedup (matja "para idempotencës": libri i fikur)
# Kërkon: docker compose up -d
set -euo pipefail
cd "$(dirname "$0")/.."

N=${N:-100}      # njoftime (priority normal → email + push = 2 dërgime secili)
TIMES=${TIMES:-10}
MODE=on; [ "${1:-}" = "--no-dedup" ] && MODE=off

json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }

echo "== channel-workers me LEDGER_DEDUP=$MODE"
LEDGER_DEDUP=$MODE docker compose up -d --wait channel-workers >/dev/null 2>&1
curl -s -X POST localhost:8090/admin/reset >/dev/null

echo "== Dërgoj $N njoftime"
for i in $(seq 1 "$N"); do
  curl -s -o /dev/null -X POST localhost:8081/v1/notifications -H 'content-type: application/json' \
    -H "Idempotency-Key: chaos-$MODE-$(date +%s%N)-$i" \
    -d "{\"app_id\":\"chaos\",\"recipient_id\":\"user-$i\",\"type\":\"promo\",\"payload\":{\"body\":\"chaos $i\"}}"
done
for _ in $(seq 1 60); do
  u=$(curl -s localhost:8090/admin/sent | json 'j.unique_deliveries')
  [ "$u" -ge $((N * 2)) ] && break; sleep 1
done
echo "   ofruesi: $u dërgime unike"

LAST=$(( 1000 / TIMES )) # 100 dërgime × 10 herë = 1 000 ridërgime
echo "== Injektoj $((LAST * TIMES)) ridërgime ($LAST dërgime × $TIMES herë)"
docker compose exec -T -e LAST="$LAST" -e TIMES="$TIMES" channel-workers node - < chaos/redeliver.js

# prit derisa grupi channel-workers të mos ketë as mesazhe të palexuara (lag) as pa XACK (pending)
backlog() {
  local total=0 s v
  for s in delivery.email delivery.sms delivery.push; do
    v=$(docker compose exec -T redis redis-cli XINFO GROUPS "$s" | awk 'p{t+=$1;p=0} /^(pending|lag)$/{p=1} END{print t+0}')
    total=$((total + v))
  done
  echo "$total"
}
t0=$(date +%s)
for _ in $(seq 1 120); do b=$(backlog); [ "$b" -eq 0 ] && break; sleep 1; done
echo "   radha u zbraz për $(( $(date +%s) - t0 )) s (mbetur: $b)"

echo "== Rezultati"
curl -s localhost:8090/admin/sent | json '"   thirrje te ofruesi: "+j.total_calls+", unike: "+j.unique_deliveries+", DYFISHIME: "+j.duplicates'
curl -s localhost:8083/health | json '"   duplicate_suppressed (libri): "+j.stats.duplicate_suppressed'

if [ "$MODE" = off ]; then
  echo "== Kthej channel-workers me librin ndezur"
  docker compose up -d --wait channel-workers >/dev/null 2>&1
fi

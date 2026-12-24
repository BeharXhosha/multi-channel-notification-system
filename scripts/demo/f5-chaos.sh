#!/usr/bin/env bash
# Demo F5: chaos nën ngarkesë, ndërsa Grafana (http://localhost:3000) dhe Jaeger (http://localhost:16686) janë të hapura.
#
#   bash scripts/demo/f5-chaos.sh redis   # brokeri (Redis) poshtë 30 s
#   bash scripts/demo/f5-chaos.sh sms     # ofruesi i SMS-ve ngec 30 s (breaker-i duhet të hapet)
#   bash scripts/demo/f5-chaos.sh worker  # channel-workers i ndalur 30 s (alarmi ServiceDown)
#
# Kërkon sistemin të nisur: npm start (ose docker compose up --build -d --wait).
# Rezultati (para/gjatë/pas) del në terminal dhe ruhet te .tmp/ (jo te docs/, që matjet e ditarit të mos mbishkruhen).
set -euo pipefail
cd "$(dirname "$0")/../.."

case "${1:-redis}" in
  redis)  FAULT=stop:redis ;;
  sms)    FAULT=provider-hang:sms ;;
  worker) FAULT=stop:channel-workers ;;
  *) echo "përdorimi: bash scripts/demo/f5-chaos.sh redis|sms|worker"; exit 2 ;;
esac

curl -fsS -m 3 http://localhost:8081/health >/dev/null || { echo "Sistemi nuk është nisur: npm start"; exit 1; }
echo "Hap Grafana-n: http://localhost:3000  ·  alarmet: http://localhost:9090/alerts  ·  gjurmët: http://localhost:16686"
echo "Prishja: $FAULT në sekondën 15, për 30 s. Ngarkesa: 10 njoftime/s për 75 s."
mkdir -p .tmp
node chaos/experiment.js --name "demo-${1:-redis}" --fault "$FAULT" --rps "${RPS:-10}" --duration 75 --fault-at 15 --fault-for 30 \
  --out ".tmp/f5-demo-${1:-redis}.json"

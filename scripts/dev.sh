#!/usr/bin/env bash
# Nis të katër shërbimet lokalisht. Ndalen me Ctrl+C.
set -u
cd "$(dirname "$0")/.."

pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null; done
  wait 2>/dev/null
}
trap cleanup EXIT INT TERM

for dir in services/*/; do
  name=$(basename "$dir")
  (cd "$dir" && exec node server.js) &
  pids+=($!)
done

echo "Shërbimet po punojnë:"
echo "  intake-api      → http://localhost:8081/health"
echo "  preference-router → http://localhost:8082/health"
echo "  channel-workers → http://localhost:8083/health"
echo "  dlq-audit       → http://localhost:8084/health"
echo "Provo: curl localhost:8081/health"
echo "Ndal:  Ctrl+C"
wait

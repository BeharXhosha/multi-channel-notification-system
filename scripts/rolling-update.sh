#!/usr/bin/env bash
# Mat një rolling update nën ngarkesë (F3, docs/rolling-update.md).
# Nis scripts/load.js, pas 5 s ndryshon Deployment-in, pret "kubectl rollout status" dhe numëron 2xx / 5xx / gabimet.
#
#   bash scripts/rolling-update.sh                          # ndryshon një variabël (RELEASE) te intake-api
#   bash scripts/rolling-update.sh --mode image --tag 0.3.1 # ndërron imazhin (duhet të jetë ndërtuar/ngarkuar)
#   bash scripts/rolling-update.sh --deployment all         # të katër shërbimet njëherësh
#   bash scripts/rolling-update.sh --naive                  # për krahasim: pa readiness, pa preStop, pa drain
#
# Opsione: --rps 50  --duration 60  --namespace notif  --url http://127.0.0.1:30081
set -euo pipefail
cd "$(dirname "$0")/.."

NS=notif; URL=http://127.0.0.1:30081; MODE=env; DEP=intake-api; RPS=50; DURATION=60; NAIVE=0; TAG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --namespace) NS=$2; shift ;;
    --url) URL=$2; shift ;;
    --mode) MODE=$2; shift ;;
    --deployment) DEP=$2; shift ;;
    --rps) RPS=$2; shift ;;
    --duration) DURATION=$2; shift ;;
    --tag) TAG=$2; shift ;;
    --naive) NAIVE=1 ;;
    -h|--help) sed -n 2,12p "$0"; exit 0 ;;
    *) echo "Opsion i panjohur: $1"; exit 2 ;;
  esac
  shift
done

APPS="intake-api preference-router channel-workers dlq-audit"
if [ "$DEP" = all ]; then TARGETS=$APPS; else TARGETS=$DEP; fi
k() { kubectl -n "$NS" "$@"; }

command -v kubectl >/dev/null || { echo "kubectl mungon"; exit 1; }
curl -fsS -m 3 "$URL/ready" >/dev/null || { echo "$URL/ready nuk përgjigjet: a është nisur cluster-i? (bash scripts/deploy-kind.sh)"; exit 1; }
[ "$MODE" = image ] && [ -z "$TAG" ] && { echo "--mode image kërkon --tag (p.sh. 0.3.1)"; exit 2; }

mkdir -p .tmp
OUT=.tmp/rolling-update-last.json

wait_rollouts() { for d in $TARGETS; do k rollout status "deployment/$d" --timeout=180s >/dev/null; done; }

if [ "$NAIVE" = 1 ]; then
  echo "== Konfigurim naiv (vetëm për krahasim): pa readinessProbe, pa preStop, minReadySeconds 0, DRAIN_MS=0"
  for d in $TARGETS; do
    k patch deployment "$d" --type=json -p '[
      {"op":"remove","path":"/spec/template/spec/containers/0/readinessProbe"},
      {"op":"remove","path":"/spec/template/spec/containers/0/lifecycle"},
      {"op":"replace","path":"/spec/minReadySeconds","value":0}]' >/dev/null
    k set env "deployment/$d" DRAIN_MS=0 >/dev/null
  done
  wait_rollouts
fi

echo "== Pod-et para:"
k get pods -l "app.kubernetes.io/part-of=notif" --no-headers | awk '{print "   " $1, $2, $3}' | grep -E "$(echo $TARGETS | tr ' ' '|')" || true

echo "== Ngarkesa: $RPS kërkesa/s për $DURATION s te $URL"
node scripts/load.js --url "$URL" --rps "$RPS" --duration "$DURATION" --out "$OUT" --quiet &
LOAD=$!
sleep 5

T0=$(date +%s)
case "$MODE" in
  env)     CHANGE="kubectl set env deployment/<d> RELEASE=$T0"
           for d in $TARGETS; do k set env "deployment/$d" "RELEASE=$T0" >/dev/null; done ;;
  image)   CHANGE="kubectl set image deployment/<d> <d>=notif/<d>:$TAG"
           for d in $TARGETS; do k set image "deployment/$d" "$d=notif/$d:$TAG" >/dev/null; done ;;
  restart) CHANGE="kubectl rollout restart deployment/<d>"
           for d in $TARGETS; do k rollout restart "deployment/$d" >/dev/null; done ;;
  *) echo "--mode duhet të jetë env, image ose restart"; kill $LOAD; exit 2 ;;
esac
echo "== Rolling update nisi: $CHANGE  ($TARGETS)"
wait_rollouts
T1=$(date +%s)
echo "== Rollout përfundoi për $((T1 - T0)) s; ngarkesa vazhdon deri në fund..."
wait $LOAD

echo "== Pod-et pas:"
k get pods -l "app.kubernetes.io/part-of=notif" --no-headers | awk '{print "   " $1, $2, $3}' | grep -E "$(echo $TARGETS | tr ' ' '|')" || true

if [ "$NAIVE" = 1 ]; then
  echo "== Rikthej konfigurimin nga k8s/"
  for d in $TARGETS; do
    k set env "deployment/$d" DRAIN_MS- >/dev/null
    k apply -f "k8s/$d.yaml" >/dev/null
  done
  wait_rollouts
fi

ROLLOUT_S=$((T1 - T0)) LABEL="$([ "$NAIVE" = 1 ] && echo naiv || echo F3) · $MODE · $DEP" node -e '
const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const failed = r.server_5xx + r.conn_errors + r.lost;
console.log("\n== Rezultati");
console.log(`   kërkesa: ${r.sent}   2xx: ${r.ok_2xx}   5xx: ${r.server_5xx}   gabime lidhjeje: ${r.conn_errors}   pa përgjigje: ${r.lost}`);
if (Object.keys(r.by_error).length) console.log(`   gabimet: ${JSON.stringify(r.by_error)}`);
console.log(`   latenca p50 ${r.latency_ms.p50} ms, p99 ${r.latency_ms.p99} ms, max ${r.latency_ms.max} ms;  rollout ${process.env.ROLLOUT_S} s`);
console.log(`   ${failed === 0 ? "✓ asnjë kërkesë e dështuar" : "✗ " + failed + " kërkesa të dështuara (" + (100 * failed / r.sent).toFixed(2) + " %)"}`);
console.log("\nRreshti për docs/rolling-update.md:");
console.log(`| ${process.env.LABEL} | ${r.rps_target} | ${r.sent} | ${r.ok_2xx} | ${r.server_5xx} | ${r.conn_errors + r.lost} | ${r.latency_ms.p99} | ${process.env.ROLLOUT_S} s |`);
' "$OUT"

#!/usr/bin/env bash
# Kthimi mbrapsht i një versioni të keq (F4, docs/rollback.md). Punon në kind lokal dhe në CI.
#
#   bash scripts/rollback-demo.sh                 # versioni i keq: konfigurim i gabuar (fjalëkalim i DB)
#   BAD=image bash scripts/rollback-demo.sh       # versioni i keq: imazh që nuk ekziston (gabim në tag)
#
# 1. Nxjerr versionin e keq te intake-api.
# 2. "kubectl rollout status" dështon: pod-i i ri nuk bëhet kurrë Ready. Falë maxUnavailable: 0 pod-et e vjetra
#    vazhdojnë t'u shërbejnë klientëve (smoke test-i kalon edhe tani).
# 3. kubectl rollout undo → kthehet revizioni i mëparshëm; smoke test-i kalon sërish.
# Exit 0 vetëm nëse kthimi mbrapsht funksionoi.
set -uo pipefail
cd "$(dirname "$0")/.."
NS=${NS:-notif}
DEP=intake-api
BAD=${BAD:-config}
BAD_TIMEOUT=${BAD_TIMEOUT:-45s}
k() { kubectl -n "$NS" "$@"; }
step() { printf '\n== %s\n' "$*"; }
pods() { k get pods -l "app.kubernetes.io/name=$DEP" -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[0].ready,STATUS:.status.phase,IMAZHI:.spec.containers[0].image' --no-headers | sed 's/^/   /'; }

step "Gjendja para: revizioni dhe pod-et"
k rollout history "deployment/$DEP" | tail -4
pods
GOOD_REV=$(k get deployment "$DEP" -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}')

step "1. Nxjerr VERSIONIN E KEQ ($BAD)"
if [ "$BAD" = image ]; then
  CUR=$(k get deployment "$DEP" -o jsonpath='{.spec.template.spec.containers[0].image}')
  k set image "deployment/$DEP" "$DEP=${CUR%:*}:does-not-exist"
  k annotate "deployment/$DEP" kubernetes.io/change-cause="versioni i keq: imazh ${CUR%:*}:does-not-exist" --overwrite >/dev/null
else
  # Release me fjalëkalim të gabuar të bazës: procesi niset, por /ready kthen 503 përgjithmonë
  k set env "deployment/$DEP" DATABASE_URL=postgres://intake:fjalekalim-i-gabuar@postgres:5432/intake
  k annotate "deployment/$DEP" kubernetes.io/change-cause="versioni i keq: DATABASE_URL me fjalëkalim të gabuar" --overwrite >/dev/null
fi

step "2. A u vendos? kubectl rollout status --timeout=$BAD_TIMEOUT"
if k rollout status "deployment/$DEP" --timeout="$BAD_TIMEOUT"; then
  echo "   ✗ rollout-i kaloi — versioni 'i keq' nuk u kap. Diçka nuk shkon me demon."; exit 1
fi
echo "   → rollout-i NUK përfundoi: pod-i i ri nuk u bë kurrë Ready"
pods
echo "   Pod-et e vjetra janë ende Ready (maxUnavailable: 0). Klientët nuk preken:"
SMOKE_TIMEOUT=20 bash scripts/smoke.sh | tail -1 | sed 's/^/   /'

step "3. KTHIMI MBRAPSHT: kubectl rollout undo deployment/$DEP"
k rollout undo "deployment/$DEP"
k rollout status "deployment/$DEP" --timeout=120s || { echo "   ✗ kthimi mbrapsht dështoi"; exit 1; }
for _ in $(seq 1 30); do   # prit që pod-i i keq të fshihet (preStop + ndalja e butë)
  [ "$(k get pods -l "app.kubernetes.io/name=$DEP" --no-headers 2>/dev/null | wc -l | tr -d ' ')" -le 2 ] && break
  sleep 1
done
pods
NOW_REV=$(k get deployment "$DEP" -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}')
echo "   Revizioni: $GOOD_REV (i mirë) → versioni i keq → $NOW_REV (kopje e revizionit $GOOD_REV)"

step "4. Smoke test pas kthimit mbrapsht"
bash scripts/smoke.sh || exit 1

step "Historia"
k rollout history "deployment/$DEP" | tail -4
echo
echo "KTHIMI MBRAPSHT: OK"

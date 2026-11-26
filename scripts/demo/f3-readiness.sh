#!/usr/bin/env bash
# Video F3: çfarë bën readiness probe kur një shërbim nuk është gati.
# Postgres ndalet → /ready kthen 503 → pod-et bëhen 0/1 (READY) dhe Kubernetes i heq nga Service-i (Endpoints bosh).
# Liveness (/health) nuk varet nga DB: RESTARTS mbetet 0, pod-et nuk riniset kot. Postgres kthehet → 1/1 sërish.
# Kërkon: bash scripts/deploy-kind.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
NS=${NS:-notif}
k() { kubectl -n "$NS" "$@"; }
pause() { echo; read -r -p "   [Enter për të vazhduar] " _ || true; echo; }
pods() { k get pods -l app.kubernetes.io/name=intake-api -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount'; }
endpoints() { k get endpointslices -l kubernetes.io/service-name=intake-api -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{" ready="}{.conditions.ready}{"\n"}{end}'; }
ready_body() { k exec deploy/intake-api -- node -e "fetch('http://127.0.0.1:8081/ready').then(async r=>console.log(r.status, await r.text()))" 2>/dev/null; }
health_code() { k exec deploy/intake-api -- node -e "fetch('http://127.0.0.1:8081/health').then(r=>console.log(r.status))" 2>/dev/null; }

echo "== 1. Gjendja normale"
pods; echo "   Endpoints të intake-api:"; endpoints | sed 's/^/     /'
echo "   /ready:  $(ready_body)"
pause

echo "== 2. Ndal Postgres (kubectl scale deployment/postgres --replicas=0)"
k scale deployment/postgres --replicas=0 >/dev/null
for _ in $(seq 1 30); do
  [ "$(k get pods -l app.kubernetes.io/name=intake-api -o jsonpath='{.items[*].status.containerStatuses[0].ready}')" = "false false" ] && break
  sleep 1
done
pods; echo "   Endpoints të intake-api (pod-et jo gati):"; endpoints | sed 's/^/     /'
echo "   /ready:  $(ready_body)"
echo "   /health: $(health_code)   ← liveness OK: procesi jeton, nuk riniset"
echo "   POST nga jashtë: $(curl -s -m 3 -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:30081/v1/notifications -H 'content-type: application/json' -H "Idempotency-Key: readiness-$(date +%s)" -d '{"app_id":"a","recipient_id":"u","type":"otp","payload":{"body":"x"}}' || true)  (000 = asnjë pod gati, Service-i nuk ka ku ta çojë)"
pause

echo "== 3. Prit 40 s: liveness (çdo 10 s, 3 dështime) NUK duhet t'i rinisë pod-et"
sleep 40
pods
pause

echo "== 4. Rikthe Postgres"
k scale deployment/postgres --replicas=1 >/dev/null
k rollout status deployment/postgres --timeout=120s >/dev/null
for _ in $(seq 1 60); do
  [ "$(k get pods -l app.kubernetes.io/name=intake-api -o jsonpath='{.items[*].status.containerStatuses[0].ready}')" = "true true" ] && break
  sleep 1
done
pods; echo "   Endpoints:"; endpoints | sed 's/^/     /'
echo "   /ready:  $(ready_body)"
echo "   POST nga jashtë: $(curl -s -m 3 -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:30081/v1/notifications -H 'content-type: application/json' -H "Idempotency-Key: readiness-ok-$(date +%s)" -d '{"app_id":"a","recipient_id":"u","type":"otp","payload":{"body":"x"}}')"

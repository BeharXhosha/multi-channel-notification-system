#!/usr/bin/env bash
# F4 · CI/CD (afati: e mërkurë, 9 dhjetor 2026, 23:59; tag: f4)
# Përdorimi: bash check-f4.sh [--build] [--cluster] [--strict]   (nga rrënja e repos, ose REPO=/rruga bash check-f4.sh)
. "$(dirname "$0")/_lib.sh"
echo "${C_B}F4 · CI/CD${C_Z}  (repo: $(pwd), tag: f4, afati: e mërkurë 9 dhjetor 2026, 23:59)"

hdr "F4 · GitHub Actions"
W=$(workflows | tr '\n' ' ')
if [ -z "$W" ]; then bad ".github/workflows/*.yml ekziston" "krijoni .github/workflows/ci.yml (test → build+push → deploy në kind → smoke)"
else
  ok "workflow: $W"
  wf_tabs && bad "workflow me tab (YAML s'pranon tab)" "zëvendësoni tab-et me hapësira" || ok "workflow pa tab (YAML i vlefshëm në këtë aspekt)"
  wf_has '^[ \t]*(on|"on"):|^on:' && wf_has 'push|pull_request|workflow_dispatch|schedule' && ok "workflow ka trigger (push / pull_request)" || bad "workflow me trigger (on: push / pull_request)" "shtoni on: push dhe pull_request"
  wf_has '^[ \t]*jobs:' && ok "workflow ka jobs:" || bad "workflow me jobs:" "përcaktoni jobs: test, build, deploy"
  if wf_has 'pytest|npm (run )?test|npm t\b|yarn test|pnpm test|go test|mvn[^#]*test|mvn[^#]*verify|gradle[^#]*test|dotnet test|cargo test|jest|vitest|rspec|phpunit|make test|tox|unittest|ctest'; then ok "hap testimi në CI"
  else bad "hap testimi në CI (pytest, npm test, go test, mvn test, dotnet test…)" "shtoni job 'test' që nis testet e shërbimeve"; fi
  if wf_has 'ghcr\.io'; then ok "push në ghcr.io"; else bad "push në ghcr.io" "login te ghcr.io me GITHUB_TOKEN dhe push imazhet (docker/build-push-action)"; fi
  wf_has 'docker/build-push-action|docker build|docker push|buildah|kaniko|buildx|ko build|jib' && ok "build i imazheve në CI" || bad "build i imazheve në CI" "përdorni docker/build-push-action ose docker build"
  wf_has 'packages:[ \t]*write' && ok "permissions: packages: write" || bad "permissions: packages: write (për push në GHCR)" "shtoni permissions: { contents: read, packages: write }"
  wf_has 'kind-action|kind create|helm/kind|k3d|k3s|minikube' && ok "deploy në kind/k3s brenda CI" || bad "deploy në kind (ose k3s) brenda CI" "përdorni helm/kind-action dhe kubectl apply"
  wf_has 'kubectl|helm |kustomize' && ok "aplikim i manifesteve (kubectl/helm/kustomize)" || bad "aplikim i manifesteve (kubectl apply / helm)" "shtoni hapin kubectl apply -f k8s/"
  wf_has 'smoke' && ok "hap smoke test në workflow" || bad "hap smoke test në workflow (referencë te scripts/smoke.sh)" "shtoni hapin 'run: ./scripts/smoke.sh'"
  if wf_has 'password:[ \t]*[A-Za-z0-9_/+-]{16,}'; then bad "workflow ka fjalëkalim të shkruar në tekst" "përdorni \${{ secrets.GITHUB_TOKEN }}"; else ok "asnjë fjalëkalim i shkruar në workflow"; fi
fi

hdr "F4 · Smoke test dhe rollback"
sm=$(first_file 'scripts/smoke*' 'scripts/*smoke*' 'smoke*.sh' 'tests/smoke*' 'test/smoke*')
[ -n "$sm" ] && ok "smoke test: $sm" || bad "scripts/smoke.sh ekziston" "krijoni scripts/smoke.sh: curl te /health dhe një rrjedhë minimale; kthen exit ≠ 0 nëse dështon"
if [ -n "$sm" ]; then
  grep -qiE 'curl|wget|http|Invoke-WebRequest|nc ' "$sm" && ok "$sm bën kërkesa HTTP" || bad "$sm duhet të bëjë kërkesa (curl) dhe të dështojë me exit ≠ 0" "shtoni curl -fsS …/health"
fi
RB=docs/rollback.md
if [ ! -s "$RB" ]; then bad "$RB ekziston" "krijoni $RB: komanda e rollback-ut dhe dëshmia që e provuat (dalja)"
else
  ok "$RB ekziston"
  grep -qiE 'rollout undo|helm rollback|rollback|revert|argocd app rollback|kubectl set image' "$RB" && ok "$RB përmban komandën e rollback-ut" || bad "$RB duhet të ketë komandën e rollback-ut" "shtoni p.sh. kubectl rollout undo deployment/<emri>"
  grep -cE '^[ \t]*```' "$RB" | { read -r n; [ "${n:-0}" -ge 2 ]; } && ok "$RB ka bllok kodi/dalje (demonstrim)" || soft "$RB pa bllok kodi me daljen e demonstrimit" "ngjitni daljen e komandës kur e provuat"
fi

hdr "F4 · README: badge ose lidhje te ekzekutimi"
ck "README: badge CI ose lidhje te Actions run" "shtoni badge: [![CI](https://github.com/<ju>/<repo>/actions/workflows/ci.yml/badge.svg)](…)" grep -qiE 'badge\.svg|actions/workflows|actions/runs|shields\.io.*github' README.md

hdr "F4 · Dorëzimi"
chk_journal f4
tag_check f4
build_checks
cluster_checks
summary F4

#!/usr/bin/env bash
# F3 · Kontejnerë + Kubernetes (afati: e mërkurë, 2 dhjetor 2026, 23:59; tag: f3)
# Përdorimi: bash check-f3.sh [--build] [--cluster] [--strict]   (nga rrënja e repos, ose REPO=/rruga bash check-f3.sh)
. "$(dirname "$0")/_lib.sh"
echo "${C_B}F3 · Kontejnerë + Kubernetes${C_Z}  (repo: $(pwd), tag: f3, afati: e mërkurë 2 dhjetor 2026, 23:59)"

hdr "F3 · Dockerfile (një për shërbim)"
[ "$(count_services)" -ge 1 ] || bad "services/<emri>/ me Dockerfile" "krijoni shërbimet te services/ (shih F1)"
for x in $(services); do
  D=$(dockerfile_of "$x")
  if [ -z "$D" ]; then bad "$x: Dockerfile" "krijoni services/$x/Dockerfile"; continue; fi
  ok "$x: $D"
  u=$(dockerfile_user "$D")
  case "$u" in
    ""|root|0|0:*|root:*) bad "$x: USER jo-root (tani: ${u:-mungon})" "shtoni RUN adduser … dhe USER <përdorues-jo-root> në $D" ;;
    *) ok "$x: USER $u" ;;
  esac
  l=$(dockerfile_latest "$D" | head -2 | tr '\n' ' ')
  [ -z "$l" ] && ok "$x: imazhe me tag të fiksuar (pa :latest)" || bad "$x: imazh pa tag të fiksuar ($l)" "përdorni version të caktuar, p.sh. python:3.12-slim"
  if [ -f "services/$x/.dockerignore" ] || [ -f .dockerignore ]; then ok "$x: .dockerignore"; else bad "$x: .dockerignore (në services/$x/ ose në rrënjë)" "krijoni .dockerignore me .git, node_modules, .venv, __pycache__, .env"; fi
done

hdr "F3 · Compose me healthchecks"
C=$(compose_file)
if [ -z "$C" ]; then bad "compose.yaml ekziston" "krijoni compose.yaml (ose compose.yml / docker-compose.yml)"
else
  ok "compose: $C"
  for x in $(services); do
    grep -q "$x" "$C" || { bad "$x: shërbimi në $C" "shtoni $x te $C"; continue; }
    service_healthcheck "$x" && ok "$x: healthcheck (në compose ose HEALTHCHECK në Dockerfile)" \
      || bad "$x: healthcheck (healthcheck: te $C ose HEALTHCHECK në Dockerfile)" "shtoni healthcheck: me test curl/wget te /health"
  done
fi

hdr "F3 · Manifestet Kubernetes"
if [ -z "$(k8s_dirs)" ]; then bad "dosja me manifeste: k8s/, deploy/k8s/, manifests/ ose kubernetes/" "krijoni k8s/ me Deployment + Service për çdo shërbim"
else
  ok "manifeste në: $(k8s_dirs | tr '\n' ' ')"
  for x in $(services); do
    dep=$(k8s_find Deployment "$x" | head -1)
    if [ -z "$dep" ]; then bad "$x: Deployment (emri ose imazhi duhet të përmbajë '$x')" "krijoni Deployment për $x te k8s/"; else
      ok "$x: Deployment ($(printf '%s' "$dep" | cut -f3))"
      [ "$(k8s_flag "$dep" 1)" = 1 ] && ok "$x: readinessProbe" || bad "$x: readinessProbe" "shtoni readinessProbe (httpGet /health) te kontejneri"
      [ "$(k8s_flag "$dep" 2)" = 1 ] && ok "$x: livenessProbe" || bad "$x: livenessProbe" "shtoni livenessProbe (httpGet /health) te kontejneri"
      [ "$(k8s_flag "$dep" 3)" = 1 ] && [ "$(k8s_flag "$dep" 4)" = 1 ] && ok "$x: resources requests + limits" || bad "$x: resources.requests dhe resources.limits" "shtoni resources: requests: {cpu, memory} dhe limits: {cpu, memory}"
    fi
    [ -n "$(k8s_find Service "$x" | head -1)" ] && ok "$x: Service" || bad "$x: Service (emri ose fajlli duhet të përmbajë '$x')" "shtoni kind: Service për $x"
  done
fi

hdr "F3 · Cluster lokal (kind ose k3s) dhe skriptet"
if has_file_glob 'scripts/*kind*' 'scripts/*k3s*' 'scripts/*k3d*' 'kind*.y*ml' 'kind/*' 'k8s/kind*' 'deploy/kind*' 'deploy/k8s/kind*' 'k3d*.y*ml' 'hack/*kind*' \
  || grep -qiE '^[a-z0-9_-]*(kind|k3s|k3d|cluster)[a-z0-9_-]*:' Makefile 2>/dev/null; then ok "konfigurim/skript për kind ose k3s (scripts/deploy-kind.sh, Makefile…)"
else bad "konfigurim/skript për kind ose k3s" "shtoni scripts/deploy-kind.sh (krijon cluster-in, ngarkon imazhet, aplikon manifestet) ose target në Makefile"; fi

hdr "F3 · Rolling update i matur (docs/rolling-update.md)"
R=docs/rolling-update.md
if [ ! -s "$R" ]; then bad "$R ekziston" "krijoni $R: sa kërkesa, sa 5xx gjatë rollout-it, komanda e përdorur"
else
  ok "$R ekziston"
  grep -qE '[0-9]' "$R" && ok "$R ka numra (matje)" || bad "$R duhet të ketë numra të matur" "shkruani numrin e kërkesave dhe të gabimeve 5xx që matët"
  ck "$R përmend 5xx / gabimet gjatë rollout-it" "shkruani sa 5xx pati gjatë rollout-it (edhe nëse 0)" grep -qiE '5xx|5[0-9][0-9]|gabim|error' "$R"
  ck "$R përmend kërkesat (numri/rate)" "shkruani sa kërkesa dërgoi testi gjatë rollout-it" grep -qiE 'kërkes|requests?|req/s|rps' "$R"
  grep -qiE 'rollout|rollingupdate|maxUnavailable|maxSurge' "$R" && ok "$R përmend rollout / rollingUpdate" || soft "$R nuk përmend rollout / rollingUpdate" "përshkruani strategjinë e rollout-it"
fi

hdr "F3 · Dorëzimi"
chk_journal f3
tag_check f3
build_checks
cluster_checks
summary F3

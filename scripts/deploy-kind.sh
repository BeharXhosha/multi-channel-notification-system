#!/usr/bin/env bash
# Ngre cluster-in lokal kind "notif" dhe vendos të gjithë sistemin (F3, ADR-008).
#
#   bash scripts/deploy-kind.sh             # krijon cluster-in (nëse mungon), ndërton + ngarkon imazhet, aplikon k8s/
#   bash scripts/deploy-kind.sh image 0.3.1 # ndërton imazhet me tag të ri dhe i ngarkon në cluster (për rolling update)
#   bash scripts/deploy-kind.sh status      # pod-et, shërbimet, /ready
#   bash scripts/deploy-kind.sh down        # fshin cluster-in
#   EXISTING=1 bash scripts/deploy-kind.sh  # përdor kontekstin aktual të kubectl (k3s, Docker Desktop) pa kind
#
# Kërkon: docker, kind, kubectl. Sistemi arrihet nga laptopi te:
#   intake-api http://127.0.0.1:30081 · dlq-audit http://127.0.0.1:30084 · fake-provider http://127.0.0.1:30090
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=notif
NS=notif
VERSION=${NOTIF_VERSION:-0.3.0}
APPS="intake-api preference-router channel-workers dlq-audit"
INFRA_IMAGES="redis:7.4.12-alpine postgres:16.16-alpine3.24"
EXISTING=${EXISTING:-0}

say() { printf '\n== %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { echo "Mungon '$1'. Instalimi: $2"; exit 1; }; }
k() { kubectl -n "$NS" "$@"; }

need docker "Docker Desktop: https://docs.docker.com/desktop/"
need kubectl "https://kubernetes.io/docs/tasks/tools/ (Windows: winget install Kubernetes.kubectl)"
[ "$EXISTING" = 1 ] || need kind "https://kind.sigs.k8s.io/docs/user/quick-start/#installation (Windows: winget install Kubernetes.kind)"
docker info >/dev/null 2>&1 || { echo "Docker nuk punon: hapni Docker Desktop dhe provoni sërish."; exit 1; }

build_images() { # $1 = tag-u
  say "Ndërtoj imazhet notif/*:$1 (docker compose build)"
  # Pa atestime "provenance": Docker Desktop (containerd image store) përndryshe krijon një indeks
  # me manifest "unknown/unknown" që "kind load" nuk e importon dot.
  BUILDX_NO_DEFAULT_ATTESTATIONS=1 NOTIF_VERSION=$1 docker compose build fake-provider $APPS
}

load_images() { # imazhet tona në cluster-in kind (kind nuk sheh imazhet e Docker-it lokal)
  [ "$EXISTING" = 1 ] && return 0
  say "Ngarkoj imazhet në kind: $*"
  kind load docker-image --name "$CLUSTER" "$@"
}

load_infra_images() { # redis/postgres: nëse ngarkimi dështon, nyja e kind i shkarkon vetë nga Docker Hub
  [ "$EXISTING" = 1 ] && return 0
  local img
  for img in $INFRA_IMAGES; do
    docker image inspect "$img" >/dev/null 2>&1 || docker pull "$img" >/dev/null 2>&1 || true
    kind load docker-image --name "$CLUSTER" "$img" >/dev/null 2>&1 \
      && echo "   $img u ngarkua" || echo "   $img: do ta shkarkojë cluster-i nga Docker Hub"
  done
}

case "${1:-up}" in
  down)
    say "Fshij cluster-in kind '$CLUSTER'"
    kind delete cluster --name "$CLUSTER"
    exit 0 ;;
  status)
    k get pods -o wide; k get svc
    curl -s -m 3 http://127.0.0.1:30081/ready; echo
    exit 0 ;;
  image)
    TAG=${2:?"përdorimi: bash scripts/deploy-kind.sh image <tag>, p.sh. 0.3.1"}
    build_images "$TAG"
    imgs=""; for a in $APPS; do imgs="$imgs notif/$a:$TAG"; done
    # shellcheck disable=SC2086
    load_images $imgs
    say "Gati. Rolling update nën ngarkesë:  bash scripts/rolling-update.sh --mode image --tag $TAG"
    exit 0 ;;
  up) ;;
  *) sed -n 2,12p "$0"; exit 2 ;;
esac

# 0. init.sql te k8s/postgres.yaml duhet të jetë i njëjtë me infra/postgres/init.sql (një burim i së vërtetës)
node -e '
const fs = require("fs");
const want = fs.readFileSync("infra/postgres/init.sql", "utf8").replace(/\r\n/g, "\n").trimEnd();
const yaml = fs.readFileSync("k8s/postgres.yaml", "utf8").replace(/\r\n/g, "\n");
const block = yaml.split("  init.sql: |\n")[1].split("\n---")[0];
const got = block.split("\n").map((l) => l.replace(/^    /, "")).join("\n").trimEnd();
if (got !== want) { console.error("k8s/postgres.yaml: init.sql ndryshon nga infra/postgres/init.sql — përditësoni ConfigMap-in"); process.exit(1); }
'

# 1. Cluster-i
if [ "$EXISTING" = 1 ]; then
  say "Përdor kontekstin aktual: $(kubectl config current-context)"
elif kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  say "Cluster-i kind '$CLUSTER' ekziston"
  kubectl config use-context "kind-$CLUSTER" >/dev/null
else
  say "Krijoj cluster-in kind '$CLUSTER' (deploy/kind/kind-config.yaml)"
  # KIND_NODE_IMAGE lejon një version tjetër të Kubernetes, p.sh. KIND_NODE_IMAGE=kindest/node:v1.33.1
  kind create cluster --config deploy/kind/kind-config.yaml --wait 180s ${KIND_NODE_IMAGE:+--image "$KIND_NODE_IMAGE"}
fi

# 2. Imazhet
build_images "$VERSION"
imgs="notif/fake-provider:$VERSION"; for a in $APPS; do imgs="$imgs notif/$a:$VERSION"; done
# shellcheck disable=SC2086
load_images $imgs
load_infra_images

# 3. Manifestet
say "Aplikoj manifestet në namespace '$NS'"
kubectl get namespace "$NS" >/dev/null 2>&1 || kubectl create namespace "$NS"
k apply -f k8s/
k apply -f deploy/kind/nodeports.yaml

# 4. Prit rollout-in
say "Pres që Deployment-et të jenë gati"
for d in postgres redis fake-provider $APPS; do
  k rollout status "deployment/$d" --timeout=180s
done

say "Gati"
k get pods
echo
printf 'intake-api /ready: '; curl -s -m 3 http://127.0.0.1:30081/ready || echo "(nuk arrihet në 127.0.0.1:30081)"
echo
cat <<EOF

Hapat e radhës:
  kubectl -n $NS get pods                          # pod-et
  bash scripts/rolling-update.sh                   # rolling update nën ngarkesë (variabël)
  bash scripts/deploy-kind.sh image 0.3.1 && bash scripts/rolling-update.sh --mode image --tag 0.3.1
  bash scripts/demo/f3-readiness.sh                # çfarë bën readiness kur Postgres bie
  bash scripts/deploy-kind.sh down                 # fshi cluster-in
EOF

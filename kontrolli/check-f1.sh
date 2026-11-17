#!/usr/bin/env bash
# Kontrolli lokal i dorëzimit F1. Del me kod 0 vetëm nëse nuk ka asnjë ✗.
# Nis vetë shërbimet, kontrollon /health dhe i ndalon.
set -u
cd "$(dirname "$0")/.."

FAIL=0
ok()   { echo "✓ $1"; }
bad()  { echo "✗ $1"; FAIL=1; }
warn() { echo "⚠ $1"; }

need_file() { [ -s "$1" ] && ok "$1" || bad "$1 mungon ose është bosh"; }

echo "== Skedarët e detyrueshëm"
for f in README.md AGENTS.md docs/slo.md docs/architecture.md docs/risks.md docs/journal/f1.md; do
  need_file "$f"
done

echo "== README: komandat e nisjes (maksimumi 3)"
if [ -s README.md ]; then
  cmds=$(awk '/^## Si niset/{s=1;next} s&&/^```/{n++; if(n==2) exit; next} s&&n==1&&NF&&$0!~/^#/{c++} END{print c+0}' README.md)
  if [ "$cmds" -ge 1 ] && [ "$cmds" -le 3 ]; then
    ok "README ka $cmds komanda te 'Si niset'"
  else
    bad "README: 'Si niset' duhet të ketë 1-3 komanda (gjetur $cmds)"
  fi
fi

echo "== SLO: të paktën 2 me numra"
slo_n=$(grep -c '^## SLO-' docs/slo.md 2>/dev/null || echo 0)
if [ "$slo_n" -ge 2 ]; then ok "docs/slo.md ka $slo_n SLO"; else bad "docs/slo.md duhet të ketë ≥ 2 seksione '## SLO-' (gjetur $slo_n)"; fi
grep -Eq '[0-9]+ ?(ms|s)\b|[0-9]+,[0-9]+ ?%|[0-9]+ ?%' docs/slo.md 2>/dev/null \
  && ok "docs/slo.md ka numra" || bad "docs/slo.md pa numra"

echo "== Arkitektura: C4 niveli 1 dhe 2"
grep -q 'C4Context'   docs/architecture.md 2>/dev/null && ok "C4 niveli 1 (C4Context)"   || bad "mungon diagrami C4Context"
grep -q 'C4Container' docs/architecture.md 2>/dev/null && ok "C4 niveli 2 (C4Container)" || bad "mungon diagrami C4Container"
grep -qi 'Pronësia e të dhënave' docs/architecture.md 2>/dev/null \
  && ok "pronësia e të dhënave" || bad "mungon seksioni 'Pronësia e të dhënave'"

echo "== ADR: të paktën 3, me seksionet e kërkuara"
adr_n=0
for f in docs/adr/[0-9][0-9][0-9]-*.md; do
  [ -e "$f" ] || continue
  adr_n=$((adr_n+1))
  for h in Konteksti Vendimi Alternativat Pasojat; do
    grep -q "^## $h" "$f" || bad "$f: mungon '## $h'"
  done
done
if [ "$adr_n" -ge 3 ]; then ok "$adr_n ADR"; else bad "duhen ≥ 3 ADR (gjetur $adr_n)"; fi

echo "== Rreziqet: të paktën 5"
risk_n=$(grep -c '^| R-[0-9]' docs/risks.md 2>/dev/null || echo 0)
if [ "$risk_n" -ge 5 ]; then ok "$risk_n rreziqe"; else bad "duhen ≥ 5 rreziqe (gjetur $risk_n)"; fi

echo "== Shërbimet dhe kontratat"
svc_n=0
pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; wait 2>/dev/null; }
trap cleanup EXIT

for dir in services/*/; do
  name=$(basename "$dir")
  svc_n=$((svc_n+1))
  if [ -s "contracts/$name.openapi.yaml" ] && grep -q '^openapi:' "contracts/$name.openapi.yaml"; then
    ok "contracts/$name.openapi.yaml"
  else
    bad "contracts/$name.openapi.yaml mungon ose nuk është OpenAPI"
  fi
  [ -s "$dir/server.js" ] || { bad "$dir/server.js mungon"; continue; }
  port=$(grep -oE 'PORT \|\| [0-9]+' "$dir/server.js" | grep -oE '[0-9]+$' | head -1)
  [ -n "$port" ] || { bad "$name: nuk gjej portën në server.js"; continue; }
  (cd "$dir" && exec node server.js >/dev/null 2>&1) &
  pids+=($!)
  eval "port_$(echo "$name" | tr '-' '_')=$port"
done
[ "$svc_n" -ge 3 ] && ok "$svc_n shërbime" || bad "duhen ≥ 3 shërbime (gjetur $svc_n)"

health_check() {
  node -e "
    fetch('http://127.0.0.1:$1/health')
      .then(async r => {
        const j = await r.json();
        process.exit(r.status === 200 && j.status === 'ok' ? 0 : 1);
      })
      .catch(() => process.exit(1))
  "
}

for dir in services/*/; do
  name=$(basename "$dir")
  var="port_$(echo "$name" | tr '-' '_')"
  port="${!var:-}"
  [ -n "$port" ] || continue
  up=0
  for _ in $(seq 1 40); do
    if health_check "$port"; then up=1; break; fi
    sleep 0.25
  done
  [ "$up" -eq 1 ] && ok "$name :$port /health → 200" || bad "$name :$port /health nuk përgjigjet"
done

echo "== Git (paralajmërime, jo gabime)"
if git rev-parse --git-dir >/dev/null 2>&1; then
  git rev-parse -q --verify refs/tags/f1 >/dev/null \
    && ok "tag f1 ekziston" \
    || warn "tag f1 nuk ekziston ende (git tag f1 && git push origin f1)"
else
  warn "nuk je në repo git (git init, push në GitHub)"
fi
grep -q 'TODO' docs/journal/f1.md 2>/dev/null && warn "docs/journal/f1.md ka ende TODO"

echo
if [ "$FAIL" -eq 0 ]; then
  echo "PËRFUNDIM: pa asnjë ✗ — dorëzimi F1 i plotë"
else
  echo "PËRFUNDIM: ka ✗ për t'u rregulluar"
fi
exit "$FAIL"

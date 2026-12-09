#!/usr/bin/env bash
# Video F4 · menu me hapat që kërkon detyra (Git Bash, nga rrënja e repos):
#   bash scripts/demo/f4-video.sh
#
#   1  push me test që DËSHTON   → pipeline-i ndalet te "1 · Teste", build dhe deploy: skipped
#   2  push i MIRË (rregullimi)  → pipeline-i kalon deri te deploy në kind + smoke test
#   3  kthimi mbrapsht i një versioni të keq (kërkon cluster-in: bash scripts/deploy-kind.sh)
#   4  pastrim: kthehu te main dhe fshi branch-in e demos
#
# Hapat 1–2 punojnë në një branch të veçantë (demo/video-…); main nuk preket kurrë.
set -uo pipefail
cd "$(dirname "$0")/../.."
STATE=.tmp/f4-demo-branch
mkdir -p .tmp

remote=$(git remote get-url origin 2>/dev/null | sed -E 's#^git@github.com:#https://github.com/#; s#\.git$##; s#^https://[^@]+@#https://#')
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
open_url() { start "" "$1" 2>/dev/null || xdg-open "$1" 2>/dev/null || open "$1" 2>/dev/null || true; }
actions_url() { echo "$remote/actions?query=branch%3A$1"; }

need_clean() {
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Ka ndryshime të paruajtura në repo. Ruajini (git stash) ose hiqini para demos."; exit 1
  fi
  git config user.email >/dev/null || { echo "Git nuk e di emrin tuaj. Ekzekutoni një herë:
  git config --global user.name \"Emri Mbiemri\"
  git config --global user.email \"email@shembull.com\""; exit 1; }
}

step1() {
  need_clean
  git fetch -q origin main
  B="demo/video-$(date +%H%M%S)"
  say "1. Branch $B nga main-i i fundit"
  git switch -q -c "$B" origin/main || exit 1
  echo "$B" > "$STATE"
  say "Prish kontratën: recipient_id → recipientId te services/intake-api/events.js"
  sed -i 's/recipient_id: n.recipient_id/recipientId: n.recipient_id/' services/intake-api/events.js
  git --no-pager diff --color services/intake-api/events.js | sed -n '5,12p'
  git commit -qam "demo(intake-api): kontrata e prishur — pipeline-i duhet të ndalet"
  say "Push"
  git push -q -u origin "$B" || exit 1
  url=$(actions_url "$B")
  echo "
Hapet GitHub Actions: $url
Pritet pas ~20 s:  1 · Teste ✗   →   2 · Build + push: skipped   →   3 · Deploy: skipped
Thuaj: \"Testi i kontratës e kapi gabimin; kodi i prishur nuk u ndërtua dhe nuk u vendos.\"
Kur të jesh gati: bash scripts/demo/f4-video.sh 2"
  open_url "$url"
}

step2() {
  B=$(cat "$STATE" 2>/dev/null) || { echo "Bëj së pari hapin 1."; exit 1; }
  [ "$(git branch --show-current)" = "$B" ] || git switch -q "$B" || exit 1
  say "2. Rregullimi: git revert (kodi kthehet si te main)"
  git revert --no-edit HEAD >/dev/null && git log --oneline -1
  git push -q origin "$B" || exit 1
  url=$(actions_url "$B")
  echo "
Hapet GitHub Actions: $url
Pritet pas ~4 min:  1 · Teste ✓  →  2 · Build + push ✓ (5 imazhe)  →  3 · Deploy në kind ✓ (smoke ✓, rollback ✓)
Hap job-in 3 dhe trego hapat 'Smoke test' dhe 'Rollback i provuar'.
Pastaj: bash scripts/demo/f4-video.sh 3   (rollback në laptop)   ose   4   (pastrim)"
  open_url "$url"
}

step3() {
  command -v kubectl >/dev/null || { echo "kubectl mungon (shih README → Kubernetes)"; exit 1; }
  if ! kubectl -n notif get deploy intake-api >/dev/null 2>&1; then
    echo "Cluster-i nuk është ngritur. Ekzekutoni: bash scripts/deploy-kind.sh"; exit 1
  fi
  say "3. Kthimi mbrapsht i një versioni të keq"
  bash scripts/rollback-demo.sh
}

step4() {
  B=$(cat "$STATE" 2>/dev/null) || { echo "S'ka branch demoje për të pastruar."; exit 0; }
  say "4. Pastrim: kthehu te main, fshi $B (lokalisht dhe në GitHub)"
  git switch -q main && git branch -q -D "$B"
  git push -q origin --delete "$B" 2>/dev/null && echo "   u fshi në GitHub" || echo "   (në GitHub: fshijeni te Branches nëse ka mbetur)"
  rm -f "$STATE"
}

choice=${1:-}
if [ -z "$choice" ]; then
  echo "Video F4 — zgjidh hapin:
  1) push me test që DËSHTON (pipeline-i ndalet)
  2) push i MIRË (deri te deploy + smoke)
  3) kthimi mbrapsht i një versioni të keq (cluster-i lokal)
  4) pastrim"
  read -r -p "Hapi: " choice
fi
case "$choice" in 1) step1 ;; 2) step2 ;; 3) step3 ;; 4) step4 ;; *) echo "Zgjidh 1, 2, 3 ose 4"; exit 2 ;; esac

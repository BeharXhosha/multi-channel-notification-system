#!/usr/bin/env bash
# Video, pjesa 3: contract test-i dështon kur prishet kontrata.
# Prish përkohësisht prodhuesin: intake-api dërgon "recipientId" në vend të "recipient_id".
# Skedari rikthehet vetë në fund (edhe me Ctrl+C).
set -uo pipefail
cd "$(dirname "$0")/../.."
F=services/intake-api/events.js
pause() { echo; read -r -p "   [Enter për të vazhduar] " _ || true; echo; }

cp "$F" "$F.bak"
trap 'mv -f "$F.bak" "$F"; echo "== $F u rikthye"' EXIT

echo "== 1. Testet me kontratën e saktë"
node --test --test-reporter=spec tests/contract/*.test.js 2>&1 | grep -E '^(✔|✖|ℹ (pass|fail))'
pause

echo "== 2. Prish kontratën: recipient_id → recipientId te $F"
sed -i 's/recipient_id: n.recipient_id/recipientId: n.recipient_id/' "$F"
grep -n 'recipientId' "$F"
pause

echo "== 3. Testet tani"
node --test --test-reporter=spec tests/contract/*.test.js 2>&1 | grep -E '^(✔|✖)|recipient_id|ℹ (pass|fail)' | head -20

#!/usr/bin/env bash
# F2 · Komunikimi (afati: e mërkurë, 25 nëntor 2026, 23:59; tag: f2)
# Përdorimi: bash check-f2.sh [--build] [--strict]   (nga rrënja e repos, ose REPO=/rruga bash check-f2.sh)
. "$(dirname "$0")/_lib.sh"
echo "${C_B}F2 · Komunikimi${C_Z}  (repo: $(pwd), tag: f2, afati: e mërkurë 25 nëntor 2026, 23:59)"

hdr "F2 · Broker-i në compose"
C=$(compose_file)
if [ -z "$C" ]; then bad "compose.yaml ekziston (ose compose.yml / docker-compose.yml)" "krijoni compose.yaml në rrënjë me shërbimet dhe broker-in"
else
  ok "compose: $C"
  compose_has_broker && ok "broker në compose (rabbitmq / nats / redis / kafka)" || bad "broker në compose: imazh rabbitmq, nats, redis ose kafka" "shtoni shërbimin e broker-it te $C (p.sh. image: redis:7)"
  n=$(compose_services "$C" | wc -l | tr -d ' ')
  [ "${n:-0}" -ge 4 ] && ok "$n shërbime në compose (shërbimet + broker/DB)" || soft "compose ka vetëm ${n:-0} shërbime (pritet ≥ 3 shërbime + broker)" "shtoni shërbimet e munguara te compose"
fi

hdr "F2 · Një thirrje sinkrone dhe një rrjedhë asinkrone (kod)"
code_has 'requests\.|httpx|axios|fetch\(|http\.(Get|Post|NewRequest)|HttpClient|RestTemplate|WebClient|urllib|got\(|grpc|reqwest|net/http' \
  && ok "thirrje sinkrone (HTTP/gRPC) në kod" || bad "asnjë thirrje sinkrone HTTP/gRPC midis shërbimeve në kod" "një shërbim duhet të thërrasë tjetrin (HTTP ose gRPC)"
code_has 'xadd|xreadgroup|xread|pika|amqp|rabbit|nats|kafka|publish|subscribe|basic_consume|consumer|redis' \
  && ok "rrjedhë asinkrone (publikim/konsumim mesazhesh) në kod" || bad "asnjë publikim/konsumim mesazhesh në kod" "një shërbim publikon ngjarje, tjetri i konsumon (radhë ose stream)"

hdr "F2 · Dokumentimi (docs/communication.md)"
M=docs/communication.md
if [ ! -s "$M" ]; then bad "$M ekziston" "krijoni $M: diagram sekuence + tabelë ngjarjesh (emri, prodhuesi, konsumatori, fusha)"
else
  ok "$M ekziston"
  ck "$M ka diagram sekuence (mermaid sequenceDiagram ose figurë)" "shtoni \`\`\`mermaid sequenceDiagram ose figurë ![..](..)" grep -qE 'sequenceDiagram|!\[[^]]*\]\([^)]+\)|<img |\.(png|svg|jpe?g)' "$M"
  r=$(md_rows "$M"); [ "${r:-0}" -ge 1 ] && ok "$M ka tabelë ngjarjesh ($r rreshta)" || bad "$M duhet të ketë tabelë ngjarjesh (Markdown)" "shtoni tabelë: ngjarja | prodhuesi | konsumatori | fushat"
  ck "$M përmend thirrjen sinkrone (HTTP/gRPC)" "shpjegoni cila thirrje është sinkrone" grep -qiE 'sinkron|sync|http|grpc|rest' "$M"
  ck "$M përmend rrjedhën asinkrone (ngjarje/broker)" "shpjegoni cila rrjedhë është asinkrone" grep -qiE 'asinkron|async|ngjarj|event|broker|stream|queue|radhë' "$M"
fi

hdr "F2 · Outbox, idempotencë, kontrata"
if grep_any 'outbox' services libs shared migrations db sql; then ok "outbox: gjurmë në kod/skema ('outbox')"
else bad "outbox: gjurmë në kod ose tabelë ('outbox')" "shtoni tabelën/klasën outbox: ngjarja shkruhet në të njëjtën transaksion me të dhënat"; fi
code_has 'idempot|dedup|processed_' && ok "konsumues idempotent (idempot / dedup / processed_)" \
  || { grep_any 'idempot|dedup|processed_' services/*/migrations services/*/db services/*/sql services/*/*.sql 2>/dev/null && ok "konsumues idempotent (në skemë)" || bad "konsumues idempotent: gjurmë ('idempot', 'dedup' ose 'processed_')" "ruani ID-të e ngjarjeve të përpunuara dhe kaloni dublikatet"; }
ct=$(find . \( -path ./.git -o -path ./node_modules -o -path ./contracts -o -name node_modules -o -name .venv \) -prune -o \( -iname '*contract*' -o -iname 'pact*' -o -iname '*.pact.*' \) -print 2>/dev/null | head -3 | tr '\n' ' ')
[ -n "$ct" ] && ok "teste kontrate: $ct" || bad "teste kontrate: fajll ose dosje me emrin 'contract' (p.sh. tests/test_contract_<shërbimi>.py)" "shtoni një test që verifikon formën e përgjigjes/ngjarjes që pret konsumatori"

hdr "F2 · Dorëzimi"
chk_journal f2
tag_check f2
build_checks
summary F2

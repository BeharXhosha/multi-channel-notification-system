# Eksperimenti chaos 1 · Ofruesi i SMS-ve ngec për 30 s

- **Data:** 2026-12-24
- **Mjedisi:** Docker Compose lokal (një kopje e çdo shërbimi), `chaos/experiment.js`
- **Ngarkesa:** 10 njoftime/s për 75 s (750 njoftime × 3 kanale = 2 250 dërgime), 10 marrës me email + SMS + push
- **Prishja:** në sekondën 15, ofruesi i SMS-ve **nuk përgjigjet** (`provider-hang:sms`: e mban lidhjen hapur 30 s). Në sekondën 45 kthehet.
- **Rezultatet e plota:** `docs/measurements/f5/sms-hang-30s-para-F4.json` dhe `sms-hang-30s-pas-F5.json`

## Hipoteza

> **Nëse** ofruesi i SMS-ve ngec 30 s, **atëherë** email-i dhe push-i nuk preken: p95 i kohës deri në SENT mbetet ≤ 1 s,
> **sepse** çdo stream ka ciklin e vet (bulkhead) dhe breaker-i i SMS-ve hapet pas 5 dështimeve, kështu që punëtori nuk pret
> më timeout-in prej 3 s. SMS-të e vonuara dorëzohen pas rikthimit, të gjitha brenda 60 s (SLO-1), me 0 dyfishime (SLO-2).

Si **bazë krahasimi** ("para") përdorëm imazhin e F4, `notif/channel-workers:0.3.1`: pa breaker, pa bulkhead, riprovim fiks pas 5 s.
Shërbimet e tjera, ngarkesa dhe prishja ishin të njëjta. Ndryshonte vetëm `channel-workers`.

## Si u ekzekutua

```bash
# para: channel-workers i F4
NOTIF_VERSION=0.3.1 docker compose up -d --no-build --no-deps --wait channel-workers
node chaos/experiment.js --name sms-hang-30s-para-F4 --fault provider-hang:sms --rps 10 --duration 75 --fault-at 15 --fault-for 30
# pas: channel-workers i F5
docker compose up -d --no-build --no-deps --wait channel-workers
node chaos/experiment.js --name sms-hang-30s-pas-F5 --fault provider-hang:sms --rps 10 --duration 75 --fault-at 15 --fault-for 30
```

## Rezultatet: para (F4) dhe pas (F5)

Koha nga `accepted_at` deri në SENT, për njoftimet e pranuara **gjatë** prishjes (300 për kanal):

| Kanali | p95 para (F4) | p95 pas (F5) | maks. para | maks. pas |
|---|---:|---:|---:|---:|
| email | **27,2 s** | **0,5 s** | 28,7 s | 0,5 s |
| push | **29,1 s** | **0,5 s** | 30,5 s | 0,5 s |
| sms (kanali i prishur) | 29,0 s | 29,5 s | 35,1 s | 31,6 s |

| Matja | Para (F4) | Pas (F5) |
|---|---:|---:|
| Thirrje që goditën ofruesin e prishur gjatë 30 s | 10 | **5** (pastaj breaker-i OPEN) |
| Rikuperimi: nga rikthimi i ofruesit deri te dërgimi i fundit i vonuar | 5,9 s | **2,4 s** |
| p95 i email/push pas rikthimit | 2,9–3,0 s | **0,5 s** |
| Dërgime brenda 60 s (të gjitha fazat, 2 250) | 100 % | 100 % |
| Dërgime në DLQ | 0 | 0 |
| Dyfishime te marrësi | 0 | 0 |
| Pranimi `POST /v1/notifications`: jo-5xx / p95 gjatë prishjes | 100 % / 7 ms | 100 % / 7 ms |

Para dhe pas prishjes (njoftimet e pranuara në sekondat 0–15), të dy versionet kishin p95 = 0,5 s për çdo kanal.

## Çfarë ndodhi vërtet

- **F4:** punëtori kishte një cikël për të tre stream-et. Çdo SMS priste 3 s timeout-in, ndërsa email-i dhe push-i prisnin në radhë pas tij.
  Një ofrues që ngec e ngadalësoi gjithë sistemin: email-i u bë 54 herë më i ngadaltë (0,5 s → 27,2 s). Ky është gabimi
  kaskadë që ADR-003 e përshkruante që në F1, por nuk e kishim matur kurrë.
- **F5:** email-i dhe push-i nuk e vunë re prishjen (p95 0,5 s para, gjatë dhe pas). Logu tregon breaker-in e SMS-ve:
  `CLOSED → OPEN` pas `5_consecutive_failures` (15 s pas fillimit, sepse 5 timeout-e × 3 s), `OPEN → HALF_OPEN` pas 15 s,
  `HALF_OPEN → CLOSED` pas 3 sondave të suksesshme, menjëherë pas rikthimit të ofruesit.
- SMS-të nuk humbën: secila mori riprovim me backoff + jitter (`retry_scheduled` me `delay_ms` të ndryshme), dhe me breaker OPEN
  riprovimi u planifikua pas gjysmë-hapjes. Të gjitha 300 arritën SENT, maksimumi 31,6 s.
- Hipoteza **u konfirmua** për email/push dhe për SLO-1/SLO-2. Një gjë nuk e prisnim: p95 i SMS-ve mbeti ~29 s në të dy versionet.
  Arsyeja: sa kohë ofruesi është poshtë, asnjë strategji nuk e dërgon SMS-në më shpejt. Breaker-i nuk e shpejton kanalin
  e prishur, por mbron të tjerët dhe ofruesin (5 thirrje në vend të 10).

## Çfarë pamë në Grafana dhe Jaeger

- **Grafana › "Circuit breaker për ofrues":** `sms` u bë OPEN (e kuqe), pastaj HALF_OPEN (e verdhë), pastaj CLOSED. Në ekzekutimin e regjistruar për videon Prometheus pa `circuit_breaker_state{provider="sms"} = 2` (OPEN) **18 s** pas fillimit të prishjes, alarmi `CircuitBreakerOpen` u ndez **24 s** pas fillimit (5 s `for` + mbledhja çdo 5 s), dhe breaker-i u kthye CLOSED rreth 33 s pas fillimit.
- **"Ofruesit: p95 i thirrjes":** SMS u ngjit te 3 s (timeout-i). Email dhe push mbetën ~10 ms.
- **"Breaker dhe riprovimet":** `riprovime/s sms` dhe `fail-fast/s sms` u rritën gjatë prishjes dhe ranë në 0 pas rikthimit.
- **Jaeger:** gjurma e një SMS-je të vonuar ka span-e `process delivery.sms` për tentativën 1 (me gabim timeout), pastaj tentativën 2 pas jitter-it,
  të gjitha me të njëjtin `trace_id` që nisi te `POST /v1/notifications`.

## Çfarë mungonte dhe çfarë mbetet

- Breaker-i është **për pod**, jo i përbashkët (ADR-003 e përmend si pasojë). Me 2 kopje, secila hapet vetë pas 5 dështimesh
  të veta, kështu që ofruesi merr deri në 10 thirrje. Për 3 kanale dhe 2 pod-e kjo mjafton. Gjendja e përbashkët në Redis mbetet për F6.
- 5 timeout-et e para prapë kushtojnë 15 s te kanali SMS. Një timeout më i shkurtër (p.sh. 1 s) do ta hapte breaker-in më shpejt,
  por ofruesit e vërtetë (SMTP, Twilio) kanë p99 mbi 1 s (ADR-010), prandaj e lamë 3 s.

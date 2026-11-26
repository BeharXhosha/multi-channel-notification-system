# Rolling update i matur nën ngarkesë (F3)

**Rezultati:** me konfigurimin e F3, **47 239 kërkesa gjatë 6 rolling update-ve, 0 gabime 5xx dhe 0 kërkesa të dështuara**, edhe me 200 kërkesa/s dhe edhe kur përditësohen të katër shërbimet njëherësh. I njëjti test me konfigurimin naiv (pa readiness, pa preStop, pa drain) humbi kërkesa në 3 nga 4 provat me 200 kërkesa/s: **44 nga 35 996**.

Vendimet: [ADR-008](adr/008-kubernetes-probat-dhe-rolling-update.md). Rezultatet e papërpunuara (JSON, prova e fundit e çdo lloji): [`measurements/f3/`](measurements/f3/).

---

## Si matet

```bash
bash scripts/deploy-kind.sh                                   # cluster-i + sistemi
bash scripts/rolling-update.sh                                # 50 kërkesa/s, ndryshon RELEASE te intake-api
bash scripts/rolling-update.sh --rps 200 --mode restart       # kubectl rollout restart
bash scripts/rolling-update.sh --rps 200 --deployment all     # të katër shërbimet njëherësh
bash scripts/deploy-kind.sh image 0.3.1 && bash scripts/rolling-update.sh --rps 200 --mode image --tag 0.3.1
bash scripts/rolling-update.sh --rps 200 --mode restart --naive   # krahasim (rikthehet vetë në fund)
```

1. `scripts/load.js` dërgon `POST /v1/notifications` te `127.0.0.1:30081` (NodePort → Service → pod-et) me ritëm fiks, secila me `Idempotency-Key` të ri. Klienti përdor **lidhje keep-alive** si një klient i vërtetë.
2. Pas 5 s skripti ndryshon Deployment-in: `kubectl set env deployment/intake-api RELEASE=<koha>`, `kubectl set image …:0.3.1` ose `kubectl rollout restart`.
3. Pret `kubectl rollout status`, pastaj ngarkesën deri në fund, që të përfshihen edhe pod-et e vjetër që po ndalen.
4. Numëron çdo përgjigje: **2xx**, **5xx**, dhe **gabime lidhjeje** (`ECONNREFUSED`, `ECONNRESET`, timeout 5 s). Edhe gabimet e lidhjes janë kërkesa të dështuara për klientin, prandaj numërohen bashkë me 5xx.

Mjedisi: cluster me një nyje (k3s v1.32 mbi Docker; skripti për kind përdor të njëjtat manifeste), `intake-api` me 2 kopje, imazhet `notif/*:0.3.0`, 26 nëntor 2026.

---

## Rezultatet

| Konfigurimi · ndryshimi · Deployment | kërkesa/s | Kërkesa | 2xx | 5xx | Gabime lidhjeje | p99 (ms) | Rollout |
|---|---|---|---|---|---|---|---|
| **F3** · variabël (`set env`) · intake-api | 50 | 2 249 | 2 249 | **0** | **0** | 14.6 | 9 s |
| **F3** · `rollout restart` · intake-api (prova 1) | 200 | 7 994 | 7 994 | **0** | **0** | 42.7 | 11 s |
| **F3** · `rollout restart` · intake-api (prova 2) | 200 | 7 999 | 7 999 | **0** | **0** | 57.1 | 12 s |
| **F3** · `rollout restart` · intake-api (prova 3) | 200 | 7 999 | 7 999 | **0** | **0** | 51.6 | 11 s |
| **F3** · variabël · **të katër shërbimet** | 200 | 11 999 | 11 999 | **0** | **0** | 94.9 | 18 s |
| **F3** · imazh `0.3.0 → 0.3.1` · intake-api | 200 | 8 999 | 8 999 | **0** | **0** | 50.3 | 12 s |
| naiv · variabël · intake-api | 50 | 2 249 | 2 249 | 0 | 0 | 56.8 | 5 s |
| naiv · `rollout restart` · intake-api (prova 1) | 200 | 7 999 | 7 982 | 0 | **17** | 96.0 | 4 s |
| naiv · `rollout restart` · intake-api (prova 2) | 200 | 7 999 | 7 988 | 0 | **11** | 99.7 | 5 s |
| naiv · `rollout restart` · intake-api (prova 3) | 200 | 7 999 | 7 999 | 0 | 0 | 70.3 | 4 s |
| naiv · variabël · **të katër shërbimet** | 200 | 11 999 | 11 983 | 0 | **16** | 154.8 | 10 s |

Gabimet te naivi: `ECONNREFUSED` 39, `ECONNRESET` 2, timeout 3. **Asnjë 5xx në asnjë provë**: gabimet ndodhin në nivelin e lidhjes, para se serveri të kthejë ndonjë përgjigje.

**"Rollout"** është koha deri te `kubectl rollout status`. F3 është më i ngadaltë (11 s kundrejt 4 s) sepse pret `minReadySeconds: 3` dhe readiness për çdo pod.

---

## Çfarë e ndryshoi rezultatin

| Konfigurimi | `maxUnavailable` | readinessProbe | preStop `sleep 5` | drain në kod (`DRAIN_MS`) |
|---|---|---|---|---|
| F3 | 0 (`maxSurge` 1) | `/ready` çdo 2 s | po | 2 s `Connection: close` + `server.close()` |
| naiv | 0 (`maxSurge` 1) | **mungon** | **mungon** | **0** (mbyllje e menjëhershme) |

Ku dështojnë kërkesat te naivi:

1. **Nisja (`ECONNREFUSED`):** pa readinessProbe, pod-i konsiderohet Ready sapo kontejneri niset. Kube-proxy e shton te Service-i para se Node të ketë hapur portin, dhe kërkesat refuzohen.
2. **Ndalja (`ECONNREFUSED`, `ECONNRESET`):** `SIGTERM` dhe heqja nga Endpoints ndodhin **paralelisht**. Pa preStop, procesi mbyll portin para se kube-proxy të ketë ndaluar së dërguari trafik atje. Lidhjet keep-alive që ekzistojnë mbyllen në mes të një kërkese.

Matje shtesë (200 kërkesa/s, `rollout restart` i `intake-api`, nga 2 prova secila), duke hequr një pjesë në një kohë:

| Çfarë u hoq | Kërkesa të dështuara |
|---|---|
| vetëm preStop | 0, 0 |
| vetëm readinessProbe | 0, 0 |
| vetëm drain-i në kod (`DRAIN_MS=0`) | 0, 0 |
| preStop **dhe** drain-i | 0, **4** (`ECONNREFUSED`) |
| të gjitha (naiv) | 16, 4 |

**Përfundimi:** asnjë pjesë e vetme nuk është "ajo që e zgjidh". Mbrojtjet e ndaljes (preStop dhe drain) mbulojnë njëra-tjetrën, dhe gabimet kthehen kur hiqen të dyja. Readiness mbron nisjen. `maxUnavailable: 0` siguron që kapaciteti nuk bie kurrë nën 2 pod-e gati. I mbajmë të gjitha, sepse kostoja është vetëm ~7 s më shumë për rollout.

**Kufizimet e matjes:** një nyje, ngarkesë vetëm te `intake-api` (shërbimet e tjera përditësohen, por trafiku i tyre është mesazhe në Redis, që nuk humbin: ADR-001). Me 50 kërkesa/s as naivi nuk dështoi: dritarja e rrezikut është disa qindra ms, ndaj u desh 200 kërkesa/s dhe disa përsëritje për ta parë.

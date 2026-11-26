# ADR-008: Kontejnerët dhe Kubernetes — imazhi, probat dhe rolling update pa ndërprerje

- **Statusi:** Pranuar
- **Data:** 2026-11-26

## Konteksti

F3 kërkon që sistemi të punojë në kontejnerë dhe në Kubernetes lokal (kind ose k3s), dhe që një përditësim (rolling update) të mos shkaktojë gabime 5xx. Deri në F2 kishim një Dockerfile me një fazë (`node:22-alpine`, 245 MB), një `/health` që në dy shërbime pyeste bazën, dhe ndalje me `process.exit` pas 3 s pavarësisht nëse mesazhi në punë kishte mbaruar.

Gjatë një rolling update ka dy momente rreziku:

1. **Nisja:** pod-i i ri shtohet te Service-i para se të jetë gati (porti s'është hapur, baza s'është lidhur) → `ECONNREFUSED` ose 503.
2. **Ndalja:** Kubernetes dërgon `SIGTERM` dhe heq pod-in nga Endpoints **paralelisht**. Për disa qindra ms kube-proxy ende dërgon trafik te një pod që po mbyllet; dhe lidhjet keep-alive që ekzistojnë mbeten të hapura te pod-i i vjetër.

## Vendimi

**Imazhi** (`services/*/Dockerfile`):
- Dy faza: `node:22.23.5-alpine3.24` vetëm për `npm ci --omit=dev`; imazhi final është `alpine:3.24.4` me binarin `node`, `libstdc++`, `libgcc` dhe kodin. Pa npm, yarn, corepack.
- Versione të fiksuara (`22.23.5`, `3.24.4`, `16.16`, `7.4.12`), kurrë `latest`.
- `USER 10001:10001` numerik, që Kubernetes ta verifikojë me `runAsNonRoot: true`.

**Probat** (`lifecycle.js`, kopje në çdo shërbim):
- **Liveness → `GET /health`**: "procesi jeton". Nuk prek DB-në (numrat e outbox-it dhe DLQ-së ruhen në memorie nga kontrolli periodik). Një rënie e Postgres nuk duhet të rinisë pod-et: rinisja nuk e ndreq bazën.
- **Readiness → `GET /ready`**: `SELECT 1` brenda 1 s (kontroll çdo 2 s), skema e krijuar, procesi jo në ndalje. 503 → pod-i hiqet nga Service-i, por nuk riniset.
- `intake-api` nuk e përfshin Redis në readiness: pranimi punon edhe pa Redis falë outbox-it (ADR-004).

**Rolling update** (`k8s/<shërbimi>.yaml`):
- `replicas: 2`, `maxUnavailable: 0`, `maxSurge: 1`, `minReadySeconds: 3`: një pod i vjetër ndalet vetëm kur i riu është Ready prej 3 s.
- `preStop: sleep 5`: procesi merr `SIGTERM` vetëm pasi kube-proxy ka hequr pod-in nga Endpoints.
- Ndalja e butë në kod: `/ready` → 503, çdo përgjigje merr `Connection: close` për 2 s (`DRAIN_MS`), pastaj `server.close()` pret kërkesat në punë; konsumuesi i Redis mbaron mesazhin aktual (`consumer.stop()`), pastaj mbyllen DB dhe Redis. Afati: 20 s, brenda `terminationGracePeriodSeconds: 30`.
- `PodDisruptionBudget` me `minAvailable: 1` për çdo shërbim.

**Siguria e pod-it:** `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`. Resources: `requests` 50m/64Mi, `limits` 500m/256Mi për shërbimet.

**Cluster-i:** kind me një nyje (`deploy/kind/kind-config.yaml`), `scripts/deploy-kind.sh` e ngre dhe e vendos. Manifestet te `k8s/` nuk kanë namespace dhe NodePort: hyrja nga laptopi (`30081`, `30084`, `30090`) është te `deploy/kind/nodeports.yaml`, që `check-f3.sh --cluster` t'i aplikojë manifestet në një namespace të përkohshëm pa përplasje portash.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Liveness dhe readiness në të njëjtin `/health` (me DB) | Rënia e Postgres do t'i rinisë të gjitha pod-et çdo 30 s pa asnjë dobi; e matëm: me liveness pa DB, `RESTARTS` mbetet 0 |
| `distroless/nodejs22` | Pothuajse e njëjta madhësi (binari i Node-it është 124 MB nga 141 MB), por pa shell: `preStop: sleep` dhe `kubectl exec` për demo nuk punojnë |
| `maxUnavailable: 1` (pa surge) | Me 2 kopje, gjysma e kapacitetit ikën gjatë përditësimit dhe pod-i i vjetër ndalet para se i riu të jetë gati |
| Vetëm `preStop` pa drain në kod (ose anasjelltas) | Secila vetëm mjaftoi në shumicën e provave, por kur hiqen të dyja shfaqen `ECONNREFUSED` (shih `docs/rolling-update.md`); i mbajmë të dyja, sepse mbulojnë njëra-tjetrën |
| StatefulSet për Postgres dhe Redis | Një kopje e vetme në F3; `Deployment` + `Recreate` + PVC mjafton. Replikimi i bazës nuk është qëllim i F3 |
| Docker Desktop Kubernetes ose minikube | kind është i lehtë, i riprodhueshëm me një skedar konfigurimi dhe e kërkon lënda; `EXISTING=1` lejon çdo cluster tjetër |

## Pasojat

- (+) Rolling update i matur me 0 kërkesa të dështuara nën 200 kërkesa/s, edhe kur përditësohen të katër shërbimet njëherësh (`docs/rolling-update.md`).
- (+) Imazhi: 174 → 141 MB skedarë, 62 → 54 MB shkarkim; asnjë mjet ndërtimi në runtime.
- (+) Rënia e Postgres nuk rinis asnjë pod (e verifikuar me `scripts/demo/f3-readiness.sh`).
- (−) Një përditësim zgjat më shumë: ~11 s për `intake-api` (minReadySeconds + preStop), ~16 s për të katër.
- (−) `lifecycle.js` dhe `consumer.js` janë kopje në çdo shërbim; `tests/contract/probes.contract.test.js` kontrollon që janë identike.
- (−) Binari i Node-it (124 MB) mbetet pjesa më e madhe e imazhit; uljet e mëtejshme kërkojnë një runtime tjetër, që nuk ia vlen në këtë fazë.

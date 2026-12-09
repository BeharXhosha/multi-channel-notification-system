# Kthimi mbrapsht (rollback) — F4

**Shkurt:** një version i keq nuk arrin kurrë te klientët, sepse pod-i i ri nuk bëhet Ready dhe falë `maxUnavailable: 0` pod-et e vjetra vazhdojnë punën. E kthejmë me një komandë:

```bash
kubectl -n notif rollout undo deployment/intake-api
```

Provohet automatikisht në **çdo ekzekutim të pipeline-it** (job-i 3, hapi "Rollback i provuar") dhe lokalisht me:

```bash
bash scripts/rollback-demo.sh              # versioni i keq: release me konfigurim të gabuar (fjalëkalim i DB)
BAD=image bash scripts/rollback-demo.sh    # versioni i keq: imazh që nuk ekziston (gabim në tag)
```

---

## Komandat

| Çfarë | Komanda |
|---|---|
| Historia e versioneve | `kubectl -n notif rollout history deployment/intake-api` |
| A u vendos versioni i ri? | `kubectl -n notif rollout status deployment/intake-api --timeout=45s` (exit ≠ 0 nëse jo) |
| Kthehu te versioni i mëparshëm | `kubectl -n notif rollout undo deployment/intake-api` |
| Kthehu te një revizion i caktuar | `kubectl -n notif rollout undo deployment/intake-api --to-revision=<N>` |
| Kthehu te një imazh i caktuar (sipas commit-it) | `kubectl -n notif set image deployment/intake-api intake-api=ghcr.io/beharxhosha/notif/intake-api:<sha>` |
| Të katër shërbimet | `for d in intake-api preference-router channel-workers dlq-audit; do kubectl -n notif rollout undo deployment/$d; done` |

Imazhet në `ghcr.io` kanë tag = **commit SHA** (asnjëherë `latest`), kështu që çdo version i vjetër mund të rivendoset saktësisht, dhe `kubectl get pods -o wide` tregon cili commit po punon.

**Kodi i keq** (për shembull një test që dështon) nuk arrin as te deploy-i: pipeline-i ndalet te job-i "1 · Teste" dhe imazhet nuk ndërtohen. Rollback-u këtu mbron nga ajo që testet nuk e kapin: konfigurimi i gabuar, imazhi i gabuar, ose një gabim që shfaqet vetëm në cluster.

---

## Demonstrimi (dalja reale)

Cluster lokal (k3s, një nyje), 9 dhjetor 2026, `bash scripts/rollback-demo.sh`. Smoke test-i është shkurtuar në rreshtin e fundit.

```text
== Gjendja para: revizioni dhe pod-et
   intake-api-5d576f5b86-4zn8d   true   Running   notif/intake-api:0.3.0
   intake-api-5d576f5b86-dj4kr   true   Running   notif/intake-api:0.3.0

== 1. Nxjerr VERSIONIN E KEQ (config)
deployment.apps/intake-api env updated

== 2. A u vendos? kubectl rollout status --timeout=45s
Waiting for deployment "intake-api" rollout to finish: 1 out of 2 new replicas have been updated...
error: timed out waiting for the condition
   → rollout-i NUK përfundoi: pod-i i ri nuk u bë kurrë Ready
   intake-api-5d576f5b86-4zn8d   true    Running   notif/intake-api:0.3.0
   intake-api-5d576f5b86-dj4kr   true    Running   notif/intake-api:0.3.0
   intake-api-67db9c7fdd-tqlrg   false   Running   notif/intake-api:0.3.0
   Pod-et e vjetra janë ende Ready (maxUnavailable: 0). Klientët nuk preken:
   SMOKE: OK

== 3. KTHIMI MBRAPSHT: kubectl rollout undo deployment/intake-api
deployment.apps/intake-api rolled back
deployment "intake-api" successfully rolled out
   intake-api-5d576f5b86-4zn8d   true    Running   notif/intake-api:0.3.0
   intake-api-5d576f5b86-dj4kr   true    Running   notif/intake-api:0.3.0
   Revizioni: 40 (i mirë) → versioni i keq → 42 (kopje e revizionit 40)

== 4. Smoke test pas kthimit mbrapsht
    auditimi: ACCEPTED ROUTED SENT:email SENT:sms
SMOKE: OK

== Historia
41        versioni i keq: DATABASE_URL me fjalëkalim të gabuar
42        <none>

KTHIMI MBRAPSHT: OK
```

Me `BAD=image` (tag `does-not-exist`) pod-i i ri mbetet `Pending` (ImagePullBackOff), smoke kalon gjatë gjithë kohës dhe `rollout undo` kthen revizionin 42 → 44.

---

## Pse funksionon

1. **Readiness** (`/ready`): pod-i me fjalëkalim të gabuar niset, por baza nuk e pranon. `/ready` kthen 503 dhe Kubernetes nuk i dërgon trafik.
2. **`maxUnavailable: 0`**: asnjë pod i vjetër nuk ndalet derisa i riu të jetë Ready. Me një version të keq, i riu s'bëhet kurrë Ready, ndaj të vjetrit mbeten.
3. **`rollout status --timeout`** e kthen gabimin si exit ≠ 0, që një skript ose pipeline ta kapë dhe të bëjë `undo`.
4. **`rollout undo`** krijon një revizion të ri me template-in e mëparshëm (40 → 42). Liveness nuk varet nga DB, ndaj pod-i i keq nuk riniset pafundësisht gjatë kësaj kohe.

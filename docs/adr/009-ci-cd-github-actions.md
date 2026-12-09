# ADR-009: CI/CD me GitHub Actions — test → build → deploy në kind → smoke → rollback

- **Statusi:** Pranuar
- **Data:** 2026-12-09

## Konteksti

F4 kërkon që çdo commit të testohet, të ndërtohet dhe të vendoset automatikisht, që një gabim ta ndalë pipeline-in, dhe që kthimi mbrapsht të jetë i provuar. Repoja është private (2 000 minuta Actions në muaj), kështu që pipeline-i duhet të jetë i shpejtë dhe të mos niset kot.

## Vendimi

Një workflow, `.github/workflows/ci.yml`, me tre jobe të lidhura me `needs`. Kur një job dështon, jobet pas tij nuk nisen:

| Job | Çfarë bën | Ndalon pipeline-in kur… |
|---|---|---|
| **1 · Teste** | `npm test` (29 contract tests), `npm ci` në çdo shërbim, sintaksa e JS dhe bash, `check-f1/f2/f3.sh` | një test ose kontroll dështon |
| **2 · Build + push** | 5 imazhe paralelisht (matrix) → `ghcr.io/beharxhosha/notif/<shërbimi>:<sha>` | një imazh nuk ndërtohet |
| **3 · Deploy + smoke + rollback** | kind me `deploy/kind/kind-config.yaml`, `kind load` e imazheve, `kubectl apply`, `rollout status`, `scripts/smoke.sh`, `scripts/rollback-demo.sh` | rollout-i, smoke ose rollback dështon |

- **Tag = commit SHA** (12 shkronja), kurrë `latest`: `kubectl get pods -o wide` tregon saktë cili commit po punon, dhe çdo version mund të rivendoset. `APP_VERSION` = SHA, ndaj duket edhe te `/health`.
- **Manifestet nuk ndryshojnë për CI:** `k8s/` mbetet me `notif/<s>:0.3.0` për laptopin; CI zëvendëson vetëm rreshtin `image:` me `sed` në një kopje (`.ci/k8s/`).
- **Repo private:** kind nuk ka kredenciale për `ghcr.io`, ndaj CI i shkarkon imazhet me `GITHUB_TOKEN` dhe i ngarkon me `kind load` (pa `imagePullSecret` në manifeste).
- **Shpejtësia:** cache i npm (`actions/setup-node`), cache i shtresave Docker (`type=gha`, një scope për shërbim), 5 build-e paralelisht, `paths-ignore` për `docs/**` dhe `*.md`, `concurrency` që anulon ekzekutimin e vjetër të të njëjtit branch.
- **Rollback në çdo ekzekutim:** job-i 3 nxjerr qëllimisht një version të keq dhe e kthen me `kubectl rollout undo`, pastaj smoke sërish. Kështu kthimi mbrapsht është i provuar në çdo commit, jo vetëm një herë për video.
- **Mbrojtja e `main`:** ruleset "Require status checks: 1 · Teste dhe 3 · Deploy…" + pa force-push. Për një repo private pa GitHub Pro, rregulli ekuivalent është te README.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Një job i vetëm | Gabimi nuk dallohet sa lehtë (test apo deploy?) dhe build-et nuk mund të jenë paralel |
| Deploy në një cluster të jashtëm (cloud) | Kosto, kredenciale; detyra kërkon kind brenda CI |
| `imagePullSecret` për ghcr.io në manifeste | Do të duhej një secret me token në `k8s/` ose në cluster për çdo mjedis; `kind load` është më i thjeshtë për CI |
| Helm ose kustomize për imazhet | Një varësi më shumë për një ndryshim të vetëm rreshti; `sed` mbi kopjen mjafton tani |
| Rollback automatik pas smoke-it që dështon | Në CI cluster-i fshihet pas çdo ekzekutimi; në prodhim do të ishte `rollout status || rollout undo` (shih `docs/rollback.md`) |

## Pasojat

- (+) Një test i thyer ndalon gjithçka para build-it; një konfigurim i keq ndalet te rollout-i; kthimi mbrapsht provohet në çdo commit.
- (+) Çdo imazh në ghcr.io lidhet me commit-in që e prodhoi.
- (−) Job-i 3 shton ~3–4 minuta (kind + rollback-demo); e pranojmë sepse vërteton gjithë sistemin.
- (−) Paketat në ghcr.io janë private (si repoja); kush do t'i shkarkojë kërkon token me `read:packages`.

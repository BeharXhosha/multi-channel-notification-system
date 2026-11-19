# ADR-005: Çdo shërbim zotëron bazën e vet të të dhënave

- **Statusi:** Pranuar
- **Data:** 2026-11-19

## Konteksti

Katër shërbimet ndryshojnë për arsye të ndryshme (shih `docs/architecture.md`). Nëse ndajnë tabela, një ndryshim skeme te njëri prish tjetrin dhe kufijtë e shërbimeve bëhen vetëm emra. Në të njëjtën kohë, `dlq-audit` ka nevojë të dijë gjendjen e një dërgimi te `channel-workers` para riderdhjes, dhe është tundim ta lexojë drejtpërdrejt.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Një bazë dhe një skemë e përbashkët | Bashkim i fortë: migrim te një shërbim prish të tjerët; asnjë kufi i vërtetë |
| Skema të ndara, i njëjti përdorues DB | Kufiri vetëm me marrëveshje; asgjë nuk e ndalon një `JOIN` mes skemave |
| Një instancë Postgres për shërbim | Izolimi më i fortë, por 4 kontejnerë Postgres lokalisht (~4 × 30 MB RAM) pa përfitim në F2 |

## Vendimi

- Një instancë Postgres në `compose.yaml`, me **katër baza** (`intake`, `router`, `workers`, `dlq`) dhe **katër përdorues**, secili pronar vetëm i bazës së vet. `CONNECT` hiqet nga `PUBLIC`, kështu që përdoruesi `dlq` fizikisht nuk mund të lidhet te `workers`.
- Komunikimi mes shërbimeve vetëm me API (HTTP) ose ngjarje (Redis Streams) — shih `docs/communication.md`.
- Tabelat që zotëron secili shërbim janë te `docs/architecture.md` · "Pronësia e të dhënave".

## Pasojat

- (+) Kufiri zbatohet nga Postgres, jo nga disiplina.
- (+) Çdo shërbim mund ta ndryshojë skemën e vet pa koordinim.
- (−) Asnjë `JOIN` mes shërbimeve: pyetjet e kryqëzuara bëhen me API (p.sh. `dlq-audit` → `GET /v1/delivery-ledger/{id}`) ose me ngjarje.
- (−) Konsistencë e vonuar mes bazave.
- **Kur do ta ndryshonim:** në prodhim (F3+) çdo bazë mund të kalojë në instancë të vetën pa ndryshim kodi — vetëm `DATABASE_URL`.

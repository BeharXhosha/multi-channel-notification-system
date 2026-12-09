# ADR-010: Ofruesit realë — email (SMTP), SMS (Twilio, Telegram) dhe push (ntfy) pas të njëjtit API

- **Statusi:** Pranuar
- **Data:** 2026-12-09

## Konteksti

Deri në F4 çdo dërgim përfundonte te `fake-provider`, që vetëm numëron. Për ta parë sistemin si produkt real, mesazhet duhet të arrijnë në email-in dhe telefonin e një personi të vërtetë, pa humbur asnjë nga garancitë (pa dyfishime, riprovim deri në afat, DLQ) dhe pa prishur demot, testet dhe CI-në që mbështeten te ofruesi i rremë.

## Vendimi

- Komponent i ri **`tools/real-provider`** me **të njëjtin API** si `fake-provider` (`POST /v1/send/{kanal}`, `GET /v1/messages/{delivery_id}`, `/health`, `/admin/*`). `channel-workers` nuk ndryshon: vetëm `PROVIDER_URL` tregon te `real-provider` në `compose.real.yaml`.
- **Kanalet:** email → SMTP me TLS (Gmail "App Password"); push → ntfy; sms → Twilio dhe/ose Telegram (`SMS_VIA`).
- **Kontaktet** (`contacts.json`, jashtë Git-it) lidhin `recipient_id` me adresat. Marrësit pa kontakt **simulohen**, ndaj demot me `ana`, `bora`… punojnë njësoj në të dyja mënyrat.
- **Gabimet:** 4xx nga shërbimi (adresë/numër/token i gabuar) → `400` → `channel-workers` e çon direkt në DLQ (`rejected`). 5xx, 429, timeout → `503` → riprovim deri në afatin 55 s.
- **Idempotenca te ofruesi:** dy thirrje me të njëjtin `delivery_id` (p.sh. riprovim pas timeout-i ndërsa i pari është ende në rrugë) ndajnë një dërgim të vetëm dhe kthejnë të njëjtën `provider_ref`. Kjo plotëson librin e dërgimeve (ADR-002) aty ku ai nuk e sheh dot: kur thirrja e parë po zgjat.
- **`PROVIDER_TIMEOUT_MS`** i konfigurueshëm te `channel-workers` (3 s si parazgjedhje; 10 s në mënyrën reale, sepse SMTP dhe Twilio zgjasin).
- **Pa varësi të jashtme** (ADR-007): klient SMTP minimal mbi `node:tls` (AUTH LOGIN, UTF-8 me base64, RFC 2047 për subjektin), dhe `fetch` për ntfy/Twilio/Telegram.
- **Privatësia:** kontaktet, token-ët dhe fjalëkalimet nuk shkruhen kurrë në log (vetëm `recipient_id`, kanali dhe mënyra). Kjo kontrollohet nga `tests/contract/real-provider.contract.test.js`.

## Alternativat

| Alternativa | Pse u refuzua |
|---|---|
| Ndryshim i `channel-workers` që t'i thërrasë shërbimet direkt | Përzien logjikën e dorëzimit me integrimet; prish testet dhe CI-në që mbështeten te ofruesi i rremë |
| `nodemailer`, SDK e Twilio | Varësi të reja (ADR-007); na duhen vetëm 3–4 thirrje HTTP dhe një bisedë SMTP |
| SendGrid/Brevo në vend të Gmail | Kërkojnë domen ose dërgues të verifikuar; Gmail me App Password është më i shpejtë për një student |
| Firebase Cloud Messaging për push | Kërkon një aplikacion mobil të vetin; ntfy është gati në telefon pa kod |
| Kontaktet në bazën e `preference-router` | Do t'i kalonte adresat në ngjarjet Redis dhe në log; tani mbeten vetëm te ofruesi |

## Pasojat

- (+) Mesazhet arrijnë realisht në telefon dhe email; ndërrimi i mënyrës është një skedar compose (`npm start` ↔ `npm run start:real`).
- (+) Garancitë e sistemit vlejnë pa ndryshim; një gabim konfigurimi del në DLQ me arsyen e shërbimit.
- (−) Idempotenca te `real-provider` mbahet në memorie: pas rinisjes së tij, një riprovim i rrallë mund të dërgojë sërish. Libri te `channel-workers` mbetet mbrojtja kryesore.
- (−) Twilio provë dërgon vetëm te numrat e verifikuar; tema ntfy është publike për këdo që e di emrin.

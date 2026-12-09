# Kanalet reale: email, SMS dhe push në telefonin tuaj

Sistemi zakonisht dërgon te një **ofrues i rremë** (`fake-provider`). Në **mënyrën reale** mesazhet shkojnë te ju: **email** në Gmail, **SMS** me Twilio dhe/ose **Telegram**, dhe **push** në aplikacionin **ntfy**. Pjesa tjetër e sistemit (pa dyfishime, riprovime, DLQ) mbetet e njëjtë. Vendimi: [ADR-010](adr/010-ofruesit-reale.md).

Nuk keni nevojë për të katërt. Konfiguroni vetëm ato që doni; të tjerat simulohen si më parë.

| Kanali | Shërbimi | Kosto | Koha e konfigurimit |
|---|---|---|---|
| Push | ntfy (aplikacion në telefon) | Falas, pa llogari | 2 min |
| Email | Gmail me "App Password" | Falas | 5 min |
| SMS | Telegram (bot) | Falas | 3 min |
| SMS | Twilio (SMS i vërtetë) | Falas me kreditin e provës; vetëm te numri juaj i verifikuar | 10 min |

---

## Hapi 0: Skedarët e konfigurimit

Në terminalin e VS Code (Git Bash), në dosjen e projektit:

```bash
npm run start:real
```

Herën e parë krijon **`.env`** dhe **`contacts.json`** nga shembujt dhe ndalet. Hapini të dy në VS Code. Asnjëri nuk shkon në GitHub (`.gitignore`).

- **`.env`**: çelësat e shërbimeve (Gmail, Telegram, Twilio).
- **`contacts.json`**: ku i shkojnë mesazhet marrësit `behar`:

```json
{
  "behar": {
    "email": "emri.juaj@gmail.com",
    "phone": "+38344123456",
    "telegram_chat_id": "123456789",
    "ntfy_topic": "njoftimet-behar-7f3k2q"
  }
}
```

Hiqni rreshtat e kanaleve që nuk i përdorni (kujdes me presjet: pas rreshtit të fundit nuk vihet presje).

---

## Push me ntfy (2 minuta)

1. Instaloni aplikacionin **ntfy** (Play Store ose App Store).
2. Në aplikacion: **+** → *Subscribe to topic* → shkruani një emër të vështirë për t'u gjetur, p.sh. `njoftimet-behar-7f3k2q`, me server **ntfy.sh** → *Subscribe*.
3. Te `contacts.json`: `"ntfy_topic": "njoftimet-behar-7f3k2q"` (i njëjti emër).

Emri i temës është si një fjalëkalim: kushdo që e di mund t'i lexojë njoftimet. Mos përdorni emra të thjeshtë si `behar`.

## Email me Gmail (5 minuta)

1. Llogaria Google → **Security** → aktivizoni **2-Step Verification** (nëse s'është).
2. Hapni **https://myaccount.google.com/apppasswords** → emri `Njoftimet` → **Create**.
3. Kopjoni fjalëkalimin me 16 shkronja (p.sh. `abcd efgh ijkl mnop`).
4. Te `.env`:
   ```
   SMTP_USER=emri.juaj@gmail.com
   SMTP_PASS=abcd efgh ijkl mnop
   ```
5. Te `contacts.json`: `"email": "adresa ku doni ta merrni"` (mund të jetë e njëjta).

Email-i i parë mund të shkojë te **Spam**; shënojeni "Not spam".

## "SMS" me Telegram (3 minuta)

1. Në Telegram kërkoni **@BotFather** → `/newbot` → një emër → një username që mbaron me `bot` (p.sh. `njoftimet_behar_bot`).
2. BotFather ju jep një **token** (p.sh. `123456:ABC-...`). Te `.env`: `TELEGRAM_BOT_TOKEN=123456:ABC-...`
3. Hapni bot-in tuaj në Telegram dhe shtypni **Start**.
4. Merrni **chat_id**: hapni në browser `https://api.telegram.org/bot<TOKEN>/getUpdates` (me token-in tuaj në vend të `<TOKEN>`) dhe kërkoni `"chat":{"id":123456789`. Ose, kur sistemi punon: http://localhost:8091/admin/telegram-chats
5. Te `contacts.json`: `"telegram_chat_id": "123456789"`.

## SMS i vërtetë me Twilio (10 minuta)

1. Regjistrohuni te **https://www.twilio.com/try-twilio** (llogari prove, me kredit falas). Verifikoni numrin tuaj të telefonit (+383…).
2. Në **Console** → *Account Info*: kopjoni **Account SID** dhe **Auth Token**.
3. **Get a trial phone number** → kopjoni numrin (p.sh. `+1 555 …`).
4. **Messaging → Settings → Geo permissions** → aktivizoni **Kosovo** (ose vendin e numrit tuaj).
5. Te `.env`:
   ```
   TWILIO_ACCOUNT_SID=AC...
   TWILIO_AUTH_TOKEN=...
   TWILIO_FROM=+1555...
   ```
6. Te `contacts.json`: `"phone": "+38344123456"` (formati ndërkombëtar, pa hapësira).

Me llogarinë e provës, SMS-i shkon **vetëm te numrat e verifikuar** dhe fillon me "Sent from your Twilio trial account".

**Twilio dhe Telegram bashkë:** si parazgjedhje SMS-i shkon në të dyja. Për vetëm njërën: te `.env` `SMS_VIA=twilio` ose `SMS_VIA=telegram`.

---

## Nisja dhe prova

```bash
npm run start:real
```

Në terminal shihni p.sh. `Kanalet: email → smtp, sms → twilio+telegram, push → ntfy`. Në **Konsolë** (hapet vetë):

1. **Marrësi:** `behar` (emri te `contacts.json`).
2. **Prioriteti high** → **SMS + email**; **normal** → **email + push**. Ose zgjidhni kanalet te "Preferencat e marrësit".
3. **Dërgo**. Brenda pak sekondave mesazhi vjen në telefon dhe në email, dhe Konsola tregon **✓ dërguar** për çdo kanal.

Marrësit e tjerë (`ana`, `bora`…) vazhdojnë të simulohen. Ndalja: `Ctrl+C`, pastaj `npm run stop`.

## Kur diçka nuk shkon

```bash
docker compose -f compose.yaml -f compose.real.yaml logs real-provider
```

| Mesazhi në log ose DLQ | Shkaku |
|---|---|
| `SMTP AUTH password → 535` | App Password i gabuar, ose 2-Step Verification joaktive |
| `sms (Twilio): HTTP 400 … 21608` | Numri nuk është i verifikuar në llogarinë e provës |
| `sms (Twilio): HTTP 400 … 21408` | Geo permissions: vendi i numrit nuk është aktivizuar |
| `sms (Telegram): HTTP 400 chat not found` | `telegram_chat_id` i gabuar, ose s'keni shtypur **Start** te bot-i |
| `sms (Telegram): HTTP 401` | Token-i i bot-it është i gabuar |
| Konsola: kanali shkon në **DLQ** me `rejected` | Gabim i përhershëm (4xx) nga shërbimi: rregulloni `.env`/`contacts.json`, pastaj **Riderdhe** |

Kur ndryshoni `.env` ose `contacts.json`: `npm run stop`, pastaj `npm run start:real`.

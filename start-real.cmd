@echo off
rem Dy-klik: menyra REALE (email, SMS dhe push te vertete). Kerkon .env dhe contacts.json, shih docs\kanalet-reale.md
cd /d "%~dp0"
npm run start:real
pause

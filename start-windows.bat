@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b)
if not exist node_modules (echo Installing... & call npm install --omit=dev)
start "" http://localhost:8080
node server/index.js
pause

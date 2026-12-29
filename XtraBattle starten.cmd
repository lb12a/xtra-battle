@echo off
chcp 65001 >nul
title XtraBattle
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js fehlt. Bitte Version 24 oder neuer von https://nodejs.org installieren. & pause & exit /b 1)
if not exist "node_modules" goto setup
if not exist "engine\target\release\xtra-engine.exe" goto setup
if not exist "ui\dist\index.html" goto setup
goto start
:setup
echo Erste Einrichtung. Das dauert einige Minuten.
node scripts\setup.mjs || (pause & exit /b 1)
:start
node src\server\main.ts
if errorlevel 1 pause

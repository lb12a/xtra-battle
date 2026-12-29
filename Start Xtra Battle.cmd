@echo off
chcp 65001 >nul
title Xtra Battle
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is missing. Please install version 24 or newer from https://nodejs.org & pause & exit /b 1)
if not exist "node_modules" goto setup
if not exist "engine\target\release\xtra-engine.exe" goto setup
if not exist "ui\dist\index.html" goto setup
goto start
:setup
echo First setup. This takes a few minutes.
node scripts\setup.mjs || (pause & exit /b 1)
:start
node src\server\main.ts
if errorlevel 1 pause

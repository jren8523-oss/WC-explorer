@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install Node.js 18 or newer from https://nodejs.org/ then run this file again.
  pause
  exit /b 1
)
node "%~dp0start.mjs" %*
if errorlevel 1 pause
endlocal

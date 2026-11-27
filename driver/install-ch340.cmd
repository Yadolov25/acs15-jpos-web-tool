@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title CH340 driver setup - ACS-15

rem Re-launch elevated if needed (UAC prompt).
net session >nul 2>&1
if %errorlevel%==0 goto elevated

echo.
echo   Administrator rights are required to install the CH340 driver.
echo   Confirming the UAC prompt...
echo.
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b 0

:elevated
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-ch340.ps1"
set "RC=%errorlevel%"
echo.
pause
exit /b %RC%

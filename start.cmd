@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title ACS-15 JPOS Web Tool

set "PORT=8080"
set "URL=http://localhost:%PORT%/"

echo.
echo   ACS-15 JPOS Web Tool - local server
echo   Open in Chrome or Edge: %URL%
echo   Demo without scale    : %URL%?demo=1
echo   CH340 driver setup    : start.cmd driver
echo.

if /i "%~1"=="driver" goto driver_install_now
if /i "%~1"=="--driver" goto driver_install_now

call :ch340_check
if /i "%CH340%"=="OK" echo   CH340 driver: installed
if /i "%CH340%"=="OK" goto start_server
goto maybe_driver

:maybe_driver
if exist "%LOCALAPPDATA%\ACS15\driver-prompt-skip" goto driver_hint
echo.
echo   The CH340 USB-serial driver is not installed on this computer.
echo   Without it Windows does not create a COM port for the scale and
echo   the browser cannot see the device. The driver is bundled with this tool.
echo.
set "ANSWER="
set /p ANSWER=  Install the CH340 driver now? [Y/N]: 
if /i "%ANSWER%"=="Y" goto driver_yes
if not exist "%LOCALAPPDATA%\ACS15" mkdir "%LOCALAPPDATA%\ACS15" >nul 2>nul
echo skipped>"%LOCALAPPDATA%\ACS15\driver-prompt-skip"
goto driver_hint

:driver_yes
call "%~dp0driver\install-ch340.cmd"
goto start_server

:driver_hint
echo   CH340 driver: not installed - run "start.cmd driver" to install it.
goto start_server

:driver_install_now
call "%~dp0driver\install-ch340.cmd"
goto start_server

:ch340_check
set "CH340=MISSING"
for /d %%D in ("%SystemRoot%\System32\DriverStore\FileRepository\ch341ser.inf_*") do set "CH340=OK"
for /d %%D in ("%SystemRoot%\System32\DriverStore\FileRepository\ch343ser.inf_*") do set "CH340=OK"
for /d %%D in ("%SystemRoot%\System32\DriverStore\FileRepository\ch34x*.inf_*") do set "CH340=OK"
exit /b 0

:start_server
echo.
where node >nul 2>nul
if not errorlevel 1 goto use_node

where py >nul 2>nul
if not errorlevel 1 goto use_py

where python >nul 2>nul
if not errorlevel 1 goto use_python

echo   ERROR: Node.js and Python were not found.
echo.
echo   Install Node.js LTS from https://nodejs.org and run this file again,
echo   or serve this folder with any local web server and open %URL%
echo   in Chrome or Edge.
echo.
echo   Note: opening index.html by double click does not work -
echo   Web Serial requires http://localhost or https://.
pause
exit /b 1

:use_node
node server.mjs --port %PORT% --open
goto done

:use_py
call :open_browser
py -m http.server %PORT% --bind 127.0.0.1
goto done

:use_python
call :open_browser
python -m http.server %PORT% --bind 127.0.0.1
goto done

:open_browser
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; $c='%ProgramFiles%\Google\Chrome\Application\chrome.exe'; $e='%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe'; if (Test-Path $c) { Start-Process $c '%URL%' } elseif (Test-Path $e) { Start-Process $e '%URL%' } else { Start-Process '%URL%' }"
exit /b 0

:done
echo.
echo   Server stopped.
echo   If the browser did not open, go to %URL%
pause

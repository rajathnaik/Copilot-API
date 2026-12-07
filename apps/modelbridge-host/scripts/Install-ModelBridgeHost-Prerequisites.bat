@echo off
setlocal EnableExtensions DisableDelayedExpansion
title ModelBridge Host Prerequisites

set "NEED_NODE=0"
set "NEED_TUNNEL=0"
set "RESULT=0"
set "ERRORLEVEL="

node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if not "%ERRORLEVEL%"=="0" set "NEED_NODE=1"
devtunnel.exe -h >nul 2>&1
if not "%ERRORLEVEL%"=="0" set "NEED_TUNNEL=1"

if "%NEED_NODE%%NEED_TUNNEL%"=="00" goto ready

echo ModelBridge Host needs the following tools on PATH:
if "%NEED_NODE%"=="1" echo   - Node.js 22 or newer
if "%NEED_TUNNEL%"=="1" echo   - Microsoft Dev Tunnels CLI
echo.

winget.exe --version >nul 2>&1
if not "%ERRORLEVEL%"=="0" goto no_winget

echo WinGet will install only the missing prerequisites.
if "%NEED_NODE%"=="1" echo The Node.js installer may ask for administrator approval.
choice /c YN /n /m "Continue with WinGet? [Y/N] "
if not "%ERRORLEVEL%"=="1" goto cancelled

if "%NEED_NODE%"=="0" goto install_tunnel
winget.exe install --id OpenJS.NodeJS.LTS --exact
if not "%ERRORLEVEL%"=="0" goto install_failed

:install_tunnel
if "%NEED_TUNNEL%"=="0" goto installed
winget.exe install --id Microsoft.devtunnel --exact
if not "%ERRORLEVEL%"=="0" goto install_failed

:installed
echo.
echo WinGet finished. Open a new terminal and rerun this script to verify PATH.
echo If it still shows a missing tool, sign out and back in to refresh PATH.
goto finish

:ready
echo Node.js 22+ and the Microsoft Dev Tunnels CLI are available.
echo Extract the ModelBridge Host bundle and open Start-ModelBridgeHost.cmd.
goto finish

:no_winget
echo WinGet is unavailable. No changes were made.
set "RESULT=1"
goto manual

:install_failed
set "RESULT=%ERRORLEVEL%"
echo.
echo WinGet did not complete the installation. Exit code: %RESULT%

:manual
echo If your device is managed, use your organization's approved installer.
if "%NEED_NODE%"=="1" echo Node.js: https://nodejs.org/en/download
if "%NEED_TUNNEL%"=="1" echo Dev Tunnels: https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started
goto finish

:cancelled
echo Cancelled. No changes were made.
set "RESULT=1"

:finish
echo.
pause
exit /b %RESULT%

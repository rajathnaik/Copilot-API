@echo off
setlocal EnableExtensions DisableDelayedExpansion
title ModelBridge Host Installer

set "SRC_DIR=%~dp0"
if "%SRC_DIR:~-1%"=="\" if not "%SRC_DIR:~3%"=="" set "SRC_DIR=%SRC_DIR:~0,-1%"
set "DEFAULT_DIR=C:\MB\Host"
set "RESULT=0"
set "ERRORLEVEL="

if not exist "%SRC_DIR%\modelbridge-host.mjs" (
  echo Missing modelbridge-host.mjs next to this installer.
  echo Extract the full ModelBridgeHost-bundle zip first, then run Install-ModelBridgeHost.bat.
  set "RESULT=1"
  goto finish
)
if not exist "%SRC_DIR%\host-launcher.mjs" (
  echo Missing host-launcher.mjs next to this installer.
  echo Extract the full ModelBridgeHost-bundle zip first, then run Install-ModelBridgeHost.bat.
  set "RESULT=1"
  goto finish
)

echo ModelBridge Host Installer
echo ==========================
echo Installs the standalone ModelBridge Host into a custom folder.
echo All host state, credentials, logs, and UI profile stay portable inside
echo ^<install-folder^>\data (nothing is written to AppData).
echo No administrator rights required.
echo.

:choose_dir
set "INSTALL_DIR="
set /p "INSTALL_DIR=Install folder [%DEFAULT_DIR%]: "
if "%INSTALL_DIR%"=="" set "INSTALL_DIR=%DEFAULT_DIR%"
set "INSTALL_DIR=%INSTALL_DIR:"=%"
if "%INSTALL_DIR%"=="" goto choose_dir
if "%INSTALL_DIR:~-1%"=="\" if not "%INSTALL_DIR:~3%"=="" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"

if "%INSTALL_DIR:~1,1%" neq ":" (
  echo Enter a full path such as C:\MB\Host or D:\Tools\ModelBridgeHost.
  echo.
  goto choose_dir
)
if "%INSTALL_DIR:~3%"=="" (
  echo Choose a folder, not the root of a drive.
  echo.
  goto choose_dir
)

if /i "%INSTALL_DIR%"=="%SRC_DIR%" (
  echo ModelBridge Host is already in "%INSTALL_DIR%".
  goto check_legacy
)

if not exist "%INSTALL_DIR%" (
  mkdir "%INSTALL_DIR%" >nul 2>&1
  if errorlevel 1 (
    echo Could not create "%INSTALL_DIR%". Choose a writable folder (for example D:\MB\Host or "%USERPROFILE%\MB\Host"^).
    echo.
    goto choose_dir
  )
)

set "WRITE_TEST=%INSTALL_DIR%\.modelbridge-write-test"
break > "%WRITE_TEST%" 2>nul
if errorlevel 1 (
  echo "%INSTALL_DIR%" is not writable. Choose another folder.
  echo.
  goto choose_dir
)
del /f /q "%WRITE_TEST%" >nul 2>&1

if exist "%INSTALL_DIR%\host-launcher.mjs" (
  where node.exe >nul 2>&1
  if not errorlevel 1 (
    echo Stopping existing ModelBridge Host in "%INSTALL_DIR%"...
    node.exe "%INSTALL_DIR%\host-launcher.mjs" stop >nul 2>&1
  )
)

echo Copying ModelBridge Host files to "%INSTALL_DIR%"...
for %%F in (
  modelbridge-host.mjs
  host-launcher.mjs
  Start-ModelBridgeHost.cmd
  Install-ModelBridgeHost.bat
  Install-ModelBridgeHost-Prerequisites.bat
  README.txt
) do (
  if exist "%SRC_DIR%\%%F" (
    copy /y "%SRC_DIR%\%%F" "%INSTALL_DIR%\%%F" >nul
    if errorlevel 1 (
      echo Failed to copy %%F to "%INSTALL_DIR%".
      set "RESULT=1"
      goto finish
    )
  )
)

echo Installed ModelBridge Host to "%INSTALL_DIR%".
echo Portable data folder: "%INSTALL_DIR%\data"

:check_legacy
set "LEGACY_DIR=%APPDATA%\ModelBridgeHost"
where node.exe >nul 2>&1
if not errorlevel 1 (
  if exist "%LEGACY_DIR%\instance.json" (
    echo Stopping legacy ModelBridge Host running from "%LEGACY_DIR%"...
    node.exe "%INSTALL_DIR%\host-launcher.mjs" stop --data-dir "%LEGACY_DIR%" >nul 2>&1
  ) else if exist "%LEGACY_DIR%\supervisor.json" (
    echo Stopping legacy ModelBridge Host supervisor from "%LEGACY_DIR%"...
    node.exe "%INSTALL_DIR%\host-launcher.mjs" stop --data-dir "%LEGACY_DIR%" >nul 2>&1
  )
)

if exist "%LEGACY_DIR%\host-state.json" (
  if not exist "%INSTALL_DIR%\data\host-state.json" (
    echo.
    echo Existing host data was found in "%LEGACY_DIR%".
    choice /c YN /n /m "Copy existing credentials, API key, and tunnel config into %INSTALL_DIR%\data? [Y/N] "
    if not errorlevel 2 (
      mkdir "%INSTALL_DIR%\data" >nul 2>&1
      xcopy "%LEGACY_DIR%\*" "%INSTALL_DIR%\data\" /e /i /y >nul
      if errorlevel 1 (
        echo Warning: some legacy files could not be copied from "%LEGACY_DIR%".
      ) else (
        del /f /q "%INSTALL_DIR%\data\instance.json" "%INSTALL_DIR%\data\supervisor.json" >nul 2>&1
        echo Copied existing host data into "%INSTALL_DIR%\data".
      )
    )
  )
)

set "STARTUP_LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ModelBridgeHost.lnk"
if exist "%STARTUP_LNK%" (
  where node.exe >nul 2>&1
  if not errorlevel 1 (
    echo Updating Start with Windows shortcut to point to "%INSTALL_DIR%"...
    node.exe "%INSTALL_DIR%\host-launcher.mjs" autostart on >nul 2>&1
  )
)
echo.

where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js 22+ is not yet on PATH.
  echo Run "%INSTALL_DIR%\Install-ModelBridgeHost-Prerequisites.bat" first, then open Start-ModelBridgeHost.cmd.
  goto finish
)

choice /c YN /n /m "Start ModelBridge Host now? [Y/N] "
if errorlevel 2 goto finish
node.exe "%INSTALL_DIR%\host-launcher.mjs" start
if errorlevel 1 set "RESULT=%ERRORLEVEL%"

:finish
echo.
pause
exit /b %RESULT%

@echo off
chcp 65001 >nul
setlocal
title TabRecorder Setup

set "REPO_URL=https://github.com/Gigdox/TabRecorder.git"
set "ZIP_URL=https://codeload.github.com/Gigdox/TabRecorder/zip/refs/heads/main"
set "TARGET_DIR=C:\Project\TabRecorder"

if exist "%~dp0updater\install.ps1" (
    set "TARGET_DIR=%~dp0"
    goto :run_install
)

echo.
echo [1/3] Downloading TabRecorder to %TARGET_DIR%...
if not exist "C:\Project" mkdir "C:\Project"

if exist "%TARGET_DIR%\.git" (
    git -C "%TARGET_DIR%" fetch origin main
    git -C "%TARGET_DIR%" reset --hard origin/main
    goto :run_install
)

where git >nul 2>nul
if %errorlevel%==0 if not exist "%TARGET_DIR%" (
    git clone "%REPO_URL%" "%TARGET_DIR%"
    if %errorlevel%==0 goto :run_install
)

echo Downloading archive from GitHub...
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; $tmp=Join-Path $env:TEMP ('tr-'+[guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Force -Path $tmp | Out-Null; $zip=Join-Path $tmp 'repo.zip'; Invoke-WebRequest -Uri '%ZIP_URL%' -OutFile $zip -UseBasicParsing; Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force; $top=Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1; New-Item -ItemType Directory -Force -Path '%TARGET_DIR%' | Out-Null; Copy-Item -Path (Join-Path $top.FullName '*') -Destination '%TARGET_DIR%' -Recurse -Force; Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue"

if not exist "%TARGET_DIR%\updater\install.ps1" (
    echo.
    echo ERROR: Failed to download TabRecorder from GitHub.
    pause
    exit /b 1
)

:run_install
if "%TARGET_DIR:~-1%"=="\" set "TARGET_DIR=%TARGET_DIR:~0,-1%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TARGET_DIR%\updater\install.ps1" -AutoUpdate -OpenBrowser
echo.
if not defined TABRECORDER_NO_PAUSE pause

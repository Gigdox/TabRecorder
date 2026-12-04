@echo off
chcp 65001 >nul
setlocal
title TabRecorder Setup

set "RELEASE_ZIP=https://github.com/Gigdox/TabRecorder/releases/latest/download/TabRecorder-release.zip"
set "FALLBACK_ZIP=https://codeload.github.com/Gigdox/TabRecorder/zip/refs/heads/main"
set "TARGET_DIR=%LOCALAPPDATA%\TabRecorder"

if exist "%~dp0updater\install.ps1" (
    set "TARGET_DIR=%~dp0"
    goto :run_install
)

echo.
echo [1/3] Downloading latest TabRecorder release to %TARGET_DIR%...
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $tmp=Join-Path $env:TEMP ('tr-rel-'+[guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Force -Path $tmp | Out-Null; try { $zip=Join-Path $tmp 'rel.zip'; $headers=@{'User-Agent'='TabRecorder-Installer'}; try { Invoke-WebRequest -Uri '%RELEASE_ZIP%' -Headers $headers -OutFile $zip -TimeoutSec 45 -UseBasicParsing } catch { Invoke-WebRequest -Uri '%FALLBACK_ZIP%' -Headers $headers -OutFile $zip -TimeoutSec 45 -UseBasicParsing }; $ext=Join-Path $tmp 'src'; Expand-Archive -LiteralPath $zip -DestinationPath $ext -Force; $src=$ext; if (-not (Test-Path (Join-Path $src 'extension\manifest.json'))) { $top=Get-ChildItem -LiteralPath $ext -Directory | Select-Object -First 1; if ($top) { $src=$top.FullName } }; New-Item -ItemType Directory -Force -Path '%TARGET_DIR%\extension','%TARGET_DIR%\updater' | Out-Null; Copy-Item -Path (Join-Path $src 'extension\*') -Destination '%TARGET_DIR%\extension' -Recurse -Force; foreach ($f in @('extension-id.txt','host.cmd','host.ps1','auto-pull.ps1','install.ps1')) { $p=Join-Path $src ('updater\'+$f); if (Test-Path $p) { Copy-Item -LiteralPath $p -Destination (Join-Path '%TARGET_DIR%\updater' $f) -Force } } } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }"

if not exist "%TARGET_DIR%\updater\install.ps1" (
    echo.
    echo ERROR: Failed to download TabRecorder from GitHub Releases.
    if not defined TABRECORDER_NO_PAUSE pause
    exit /b 1
)

:run_install
if "%TARGET_DIR:~-1%"=="\" set "TARGET_DIR=%TARGET_DIR:~0,-1%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TARGET_DIR%\updater\install.ps1" -AutoUpdate -OpenBrowser
echo.
if not defined TABRECORDER_NO_PAUSE pause

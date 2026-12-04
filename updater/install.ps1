# Установка и настройка «Запись вкладок» (TabRecorder) без прав администратора.
param(
    [switch]$AutoUpdate,
    [switch]$OpenBrowser,
    [switch]$NoClipboard
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$projectRoot = Split-Path -Parent $PSScriptRoot
$extDir = Join-Path $projectRoot "extension"
$hostCmd = Join-Path $PSScriptRoot "host.cmd"
$hostName = "org.tabrecorder.updater"
$hostManifest = Join-Path $PSScriptRoot "$hostName.json"
$idFile = Join-Path $PSScriptRoot "extension-id.txt"

if (-not (Test-Path -LiteralPath $idFile)) {
    throw "Не найден файл updater/extension-id.txt"
}
$extId = (Get-Content -LiteralPath $idFile -Raw -Encoding UTF8).Trim()

# 1. При запуске с -AutoUpdate подтягиваем свежую версию (в режиме разработчика через git)
if ($AutoUpdate -and (Test-Path -LiteralPath (Join-Path $projectRoot ".git"))) {
    $gitExe = (Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
    if ($gitExe) {
        Write-Host "[1/3] Проверяем свежую версию на GitHub..." -ForegroundColor Cyan
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $env:GIT_TERMINAL_PROMPT = "0"
            $env:GCM_INTERACTIVE = "never"
            $null = & $gitExe -C $projectRoot fetch origin main 2>&1
            if ($LASTEXITCODE -eq 0) {
                $dirty = & $gitExe -C $projectRoot status --porcelain 2>&1
                if (-not $dirty) {
                    $null = & $gitExe -C $projectRoot pull --ff-only origin main 2>&1
                } else {
                    Write-Host "      Найдены локальные правки, оставляем их без сброса." -ForegroundColor Yellow
                }
            } else {
                Write-Host "      Не удалось связаться с GitHub - продолжаем установку локальной версии." -ForegroundColor Yellow
            }
        } catch {
            Write-Host "      Пропускаем проверку GitHub - продолжаем локальную установку." -ForegroundColor Yellow
        } finally {
            $ErrorActionPreference = $prevEap
        }
    }
}

# 2. Создаём манифест Native Messaging Host и регистрируем в HKCU (права админа не нужны)
Write-Host "[2/3] Подключаем автообновление..." -ForegroundColor Cyan
$manifestObj = [ordered]@{
    name = $hostName
    description = "Автообновление расширения Запись вкладок"
    path = $hostCmd
    type = "stdio"
    allowed_origins = @("chrome-extension://$extId/")
}
$json = $manifestObj | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($hostManifest, $json, (New-Object Text.UTF8Encoding($false)))

$browsers = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts",
    "HKCU:\Software\Yandex\YandexBrowser\NativeMessagingHosts"
)
foreach ($baseKey in $browsers) {
    $rp = Join-Path $baseKey $hostName
    New-Item -Path $rp -Force | Out-Null
    Set-ItemProperty -Path $rp -Name "(Default)" -Value $hostManifest
    # Аккуратно убираем старый ключ, если ранее стояла ранняя версия
    $legacyKey = Join-Path $baseKey "ru.aleksey.tabrecorder"
    if (Test-Path -LiteralPath $legacyKey) {
        Remove-Item -LiteralPath $legacyKey -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 2б. Регистрируем тихую фоновую задачу обновления каждый час (без прав администратора)
$autoPullPs1 = Join-Path $PSScriptRoot "auto-pull.ps1"
if (Test-Path -LiteralPath $autoPullPs1) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $vbsLauncher = Join-Path $PSScriptRoot "silent-update.vbs"
        $vbsContent = "CreateObject(""Wscript.Shell"").Run ""powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """"$autoPullPs1"""""", 0, False"
        [IO.File]::WriteAllText($vbsLauncher, $vbsContent, [Text.Encoding]::ASCII)
        $null = & schtasks.exe /Create /F /TN "TabRecorder-AutoUpdate" /SC HOURLY /MO 1 /TR "wscript.exe `"$vbsLauncher`"" 2>&1
    } catch {} finally {
        $ErrorActionPreference = $prevEap
    }
}

# 3. Копируем путь к папке extension в буфер обмена и открываем страницу расширений Chrome
if (-not $NoClipboard) {
    try { Set-Clipboard -Value $extDir } catch {}
}

$chromeExe = @(
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

if ($OpenBrowser -and $chromeExe) {
    Write-Host "[3/3] Открываем chrome://extensions в Chrome..." -ForegroundColor Cyan
    Start-Process -FilePath $chromeExe -ArgumentList "chrome://extensions"
}

$ver = ""
try {
    $m = Get-Content -LiteralPath (Join-Path $extDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    $ver = [string]$m.version
} catch {}

Write-Host ""
Write-Host "============================================================" -ForegroundColor DarkGray
Write-Host " Готово! «Запись вкладок» v$ver установлена." -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor DarkGray
Write-Host ""
Write-Host "Путь к расширению уже скопирован в буфер обмена:" -ForegroundColor Cyan
Write-Host "  $extDir" -ForegroundColor Yellow
Write-Host ""
Write-Host "Осталось сделать 3 клика в открывшемся окне Chrome (один раз):" -ForegroundColor White
Write-Host "  1. Справа вверху включите 'Режим разработчика'."
Write-Host "  2. Нажмите 'Загрузить распакованное расширение', затем Ctrl+V и Enter."
Write-Host "  3. Нажмите на значок пазла вверху справа и закрепите 'Запись вкладок'."
Write-Host ""
Write-Host "Все следующие обновления будут приходить автоматически." -ForegroundColor Green

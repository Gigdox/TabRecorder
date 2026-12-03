# Установка автообновлятора расширения «Запись вкладок» без прав администратора.
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$projectRoot = Split-Path -Parent $PSScriptRoot
$extDir = Join-Path $projectRoot "extension"
$hostCmd = Join-Path $PSScriptRoot "host.cmd"
$hostManifest = Join-Path $PSScriptRoot "ru.aleksey.tabrecorder.json"
$idFile = Join-Path $PSScriptRoot "extension-id.txt"

if (-not (Test-Path -LiteralPath $idFile)) {
    throw "Не найден файл updater/extension-id.txt"
}
$extId = (Get-Content -LiteralPath $idFile -Raw -Encoding UTF8).Trim()

# 1. Создаём манифест Native Messaging Host с точным путём на этом компьютере
$manifestObj = [ordered]@{
    name = "ru.aleksey.tabrecorder"
    description = "Автообновление расширения Запись вкладок с GitHub"
    path = $hostCmd
    type = "stdio"
    allowed_origins = @("chrome-extension://$extId/")
}
$json = $manifestObj | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($hostManifest, $json, (New-Object Text.UTF8Encoding($false)))

# 2. Регистрируем в HKCU (права администратора не требуются) для Chrome, Edge и Яндекс Браузера
$regPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\ru.aleksey.tabrecorder",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\ru.aleksey.tabrecorder",
    "HKCU:\Software\Yandex\YandexBrowser\NativeMessagingHosts\ru.aleksey.tabrecorder"
)
foreach ($rp in $regPaths) {
    New-Item -Path $rp -Force | Out-Null
    Set-ItemProperty -Path $rp -Name "(Default)" -Value $hostManifest
}

Write-Host ""
Write-Host "Готово! Обновлятор подключён для этого компьютера (без прав администратора)." -ForegroundColor Green
Write-Host ""
Write-Host "Что сделать один раз в Chrome:" -ForegroundColor Cyan
Write-Host "1. Откройте chrome://extensions и включите 'Режим разработчика' (справа вверху)."
Write-Host "2. Нажмите 'Загрузить распакованное расширение' и выберите папку:"
Write-Host "   $extDir" -ForegroundColor Yellow
Write-Host "3. Закрепите значок 'Запись вкладок' на панели браузера."
Write-Host ""
Write-Host "Постоянный ID расширения: $extId" -ForegroundColor DarkGray
Write-Host ""

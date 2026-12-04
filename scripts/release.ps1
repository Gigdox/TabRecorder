# Сборка и публикация чистого релиза «Запись вкладок» в GitHub Releases.
# В релизный архив попадают СТРОГО только extension/ и updater/ без тестов, git и локальных файлов.
param(
    [string]$Notes = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$projectRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $projectRoot "extension\manifest.json"
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$manifest.version
$tag = "v$version"

Write-Host "=== Подготовка релиза TabRecorder $tag ===" -ForegroundColor Cyan

# 1. Прогон всех тестов до сборки
Write-Host "[1/4] Проверка синтаксиса и автотестов..." -ForegroundColor Cyan
Get-ChildItem (Join-Path $projectRoot "extension") -Recurse -Filter "*.js" | ForEach-Object {
    & node --check $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "Ошибка синтаксиса JS: $($_.FullName)" }
}
& node (Join-Path $projectRoot "tests\run-tests.mjs")
if ($LASTEXITCODE -ne 0) { throw "Модульные тесты не прошли!" }
& node (Join-Path $projectRoot "tests\chrome-e2e.mjs")
if ($LASTEXITCODE -ne 0) { throw "Живая проверка в Chrome не прошла!" }

# 2. Сборка чистого архива (только extension/ и нужные файлы updater/)
Write-Host "[2/4] Сборка чистого релизного архива..." -ForegroundColor Cyan
$distDir = Join-Path $projectRoot "dist"
$stageDir = Join-Path $distDir "stage-$tag"
if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir "extension"), (Join-Path $stageDir "updater") | Out-Null

Copy-Item -Path (Join-Path $projectRoot "extension\*") -Destination (Join-Path $stageDir "extension") -Recurse -Force
foreach ($f in @("extension-id.txt", "host.cmd", "host.ps1", "auto-pull.ps1", "install.ps1")) {
    Copy-Item -LiteralPath (Join-Path $projectRoot "updater\$f") -Destination (Join-Path $stageDir "updater\$f") -Force
}

$zipPath = Join-Path $distDir "TabRecorder-release.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Compress-Archive -Path (Join-Path $stageDir "extension"), (Join-Path $stageDir "updater") -DestinationPath $zipPath -CompressionLevel Optimal
Remove-Item -LiteralPath $stageDir -Recurse -Force

$installerOut = Join-Path $distDir "Установить-TabRecorder.cmd"
Copy-Item -LiteralPath (Join-Path $projectRoot "Установить.cmd") -Destination $installerOut -Force

$zipSizeKb = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1KB, 1)
Write-Host "      Собран чистый архив: $zipPath ($zipSizeKb КБ)" -ForegroundColor Green

if ($DryRun) {
    Write-Host "DryRun завершён без публикации на GitHub." -ForegroundColor Yellow
    exit 0
}

# 3. Публикация в GitHub Releases через gh
Write-Host "[3/4] Публикация релиза $tag на GitHub..." -ForegroundColor Cyan
$ghExe = "C:\Program Files\GitHub CLI\gh.exe"
if (-not (Test-Path -LiteralPath $ghExe)) { $ghExe = (Get-Command gh).Path }

$releaseNotes = if ($Notes) { $Notes } else {
    "Стабильный релиз «Запись вкладок» $tag.`n`nДля установки скачайте один файл ``Установить-TabRecorder.cmd`` и запустите его двойным кликом (права администратора и git не требуются)."
}

$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$null = & $ghExe release view $tag --repo Gigdox/TabRecorder 2>&1
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prevEap

if ($exists) {
    & $ghExe release upload $tag $zipPath $installerOut --clobber --repo Gigdox/TabRecorder
    if ($LASTEXITCODE -ne 0) { throw "Не удалось обновить файлы релиза $tag" }
    & $ghExe release edit $tag --notes $releaseNotes --repo Gigdox/TabRecorder
} else {
    & $ghExe release create $tag $zipPath $installerOut --title "Запись вкладок $tag" --notes $releaseNotes --latest --repo Gigdox/TabRecorder
    if ($LASTEXITCODE -ne 0) { throw "Не удалось создать релиз $tag" }
}

Write-Host "[4/4] Релиз $tag опубликован!" -ForegroundColor Green
Write-Host "      Ссылка для передачи пользователям:" -ForegroundColor Cyan
Write-Host "      https://github.com/Gigdox/TabRecorder/releases/latest/download/Установить-TabRecorder.cmd" -ForegroundColor Yellow

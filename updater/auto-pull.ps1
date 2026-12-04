# Тихое фоновое обновление TabRecorder (вызывается Планировщиком Windows без окон).
# В пользовательской папке (без .git) берёт только стабильный релиз TabRecorder-release.zip.
$ErrorActionPreference = "SilentlyContinue"
$projectRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $projectRoot "extension\manifest.json"
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "never"

if (Test-Path -LiteralPath (Join-Path $projectRoot ".git")) {
    $gitExe = (Get-Command git -CommandType Application | Select-Object -First 1).Path
    if ($gitExe) {
        $null = & $gitExe -C $projectRoot fetch origin main 2>&1
        if ($LASTEXITCODE -eq 0) {
            $ahead = (& $gitExe -C $projectRoot rev-list origin/main..HEAD --count 2>&1 | Out-String).Trim()
            if ($ahead -eq "0") {
                $null = & $gitExe -C $projectRoot reset --hard origin/main 2>&1
            } else {
                $null = & $gitExe -C $projectRoot pull --ff-only origin main 2>&1
            }
        }
        exit 0
    }
}

$oldVer = ""
if (Test-Path -LiteralPath $manifestPath) {
    $oldVer = [string]((Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
}

$releaseZipUrl = "https://github.com/Gigdox/TabRecorder/releases/latest/download/TabRecorder-release.zip"
$tmp = Join-Path $env:TEMP ("tr-bg-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
    $zipFile = Join-Path $tmp "release.zip"
    Invoke-WebRequest -Uri $releaseZipUrl -Headers @{ "User-Agent" = "TabRecorder-Updater" } -OutFile $zipFile -TimeoutSec 35 -UseBasicParsing
    $extDir = Join-Path $tmp "src"
    Expand-Archive -LiteralPath $zipFile -DestinationPath $extDir -Force
    $newManifest = Join-Path $extDir "extension\manifest.json"
    if (Test-Path -LiteralPath $newManifest) {
        $newVer = [string]((Get-Content -LiteralPath $newManifest -Raw -Encoding UTF8 | ConvertFrom-Json).version)
        if ($newVer -and $newVer -ne $oldVer) {
            Copy-Item -Path (Join-Path $extDir "extension\*") -Destination (Join-Path $projectRoot "extension") -Recurse -Force
            foreach ($f in @("host.ps1", "auto-pull.ps1", "install.ps1")) {
                $src = Join-Path $extDir "updater\$f"
                if (Test-Path -LiteralPath $src) {
                    Copy-Item -LiteralPath $src -Destination (Join-Path $projectRoot "updater\$f") -Force
                }
            }
        }
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force
}

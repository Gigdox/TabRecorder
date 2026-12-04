# Тихое фоновое обновление папки TabRecorder с GitHub (вызывается Планировщиком Windows без окон).
$ErrorActionPreference = "SilentlyContinue"
$projectRoot = Split-Path -Parent $PSScriptRoot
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

$zipUrl = "https://codeload.github.com/Gigdox/TabRecorder/zip/refs/heads/main"
$tmp = Join-Path $env:TEMP ("tr-bg-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
    $zipFile = Join-Path $tmp "repo.zip"
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipFile -TimeoutSec 35 -UseBasicParsing
    $extDir = Join-Path $tmp "src"
    Expand-Archive -LiteralPath $zipFile -DestinationPath $extDir -Force
    $top = Get-ChildItem -LiteralPath $extDir -Directory | Select-Object -First 1
    if ($top) {
        Copy-Item -Path (Join-Path $top.FullName "extension\*") -Destination (Join-Path $projectRoot "extension") -Recurse -Force
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force
}

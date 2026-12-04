# Native Messaging Host для автообновления расширения «Запись вкладок» с GitHub.
# Работает без прав администратора, stdout зарезервирован строго под протокол Chrome.
$ErrorActionPreference = "Stop"
$env:GCM_INTERACTIVE = "never"
$env:GIT_TERMINAL_PROMPT = "0"
$env:GIT_MERGE_AUTOEDIT = "no"
$env:LC_ALL = "C"

$projectRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $projectRoot "extension\manifest.json"
$localConfigPath = Join-Path $PSScriptRoot "config.local.json"

$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-Exact([int]$count) {
    $buffer = New-Object byte[] $count
    $done = 0
    while ($done -lt $count) {
        $n = $stdin.Read($buffer, $done, $count - $done)
        if ($n -le 0) { return $null }
        $done += $n
    }
    return ,$buffer
}

function Send-Reply($reply) {
    $jsonText = $reply | ConvertTo-Json -Compress -Depth 6
    $bytes = [Text.Encoding]::UTF8.GetBytes($jsonText)
    $stdout.Write([BitConverter]::GetBytes([int]$bytes.Length), 0, 4)
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

function Get-ManifestVersion([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return "" }
    $obj = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    return [string]$obj.version
}

function Run-Git([string[]]$gitArgs, [int]$timeoutMs = 45000) {
    $gitExe = (Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
    if (-not $gitExe) { return [pscustomobject]@{ Code = -1; Out = ""; Err = "git not found" } }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("tr-upd-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $outF = Join-Path $tmp "out.txt"
    $errF = Join-Path $tmp "err.txt"
    $inF  = Join-Path $tmp "in.txt"
    [IO.File]::WriteAllText($inF, "")
    try {
        $quoted = ($gitArgs | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join " "
        $p = Start-Process -FilePath $gitExe -ArgumentList $quoted -WorkingDirectory $projectRoot -NoNewWindow -PassThru `
            -RedirectStandardInput $inF -RedirectStandardOutput $outF -RedirectStandardError $errF
        $null = $p.Handle
        if (-not $p.WaitForExit($timeoutMs)) {
            & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null
            return [pscustomobject]@{ Code = 124; Out = ""; Err = "Таймаут ожидания GitHub" }
        }
        $o = if (Test-Path $outF) { [IO.File]::ReadAllText($outF, [Text.Encoding]::UTF8).Trim() } else { "" }
        $e = if (Test-Path $errF) { [IO.File]::ReadAllText($errF, [Text.Encoding]::UTF8).Trim() } else { "" }
        return [pscustomobject]@{ Code = $p.ExitCode; Out = $o; Err = $e }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Update-ViaReleaseZip([string]$repoUrl, [string]$branch) {
    if ($repoUrl -notmatch 'github\.com[:/]([^/]+)/([^/.]+)') {
        return @{ ok = $false; updated = $false; message = "Укажите корректный адрес репозитория GitHub." }
    }
    $owner = $Matches[1]
    $repo = $Matches[2]
    $oldVer = Get-ManifestVersion $manifestPath
    $releaseZipUrl = "https://github.com/$owner/$repo/releases/latest/download/TabRecorder-release.zip"
    $branchZipUrl = "https://codeload.github.com/$owner/$repo/zip/refs/heads/$branch"
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("tr-zip-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
        $headers = @{ "User-Agent" = "TabRecorder-Updater" }
        if (Test-Path -LiteralPath $localConfigPath) {
            $cfg = Get-Content -LiteralPath $localConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($cfg.githubToken) { $headers["Authorization"] = "Bearer $($cfg.githubToken)" }
        }
        $zipFile = Join-Path $tmp "release.zip"
        $fromRelease = $true
        try {
            Invoke-WebRequest -Uri $releaseZipUrl -Headers $headers -OutFile $zipFile -TimeoutSec 40 -UseBasicParsing
        } catch {
            $fromRelease = $false
            Invoke-WebRequest -Uri $branchZipUrl -Headers $headers -OutFile $zipFile -TimeoutSec 40 -UseBasicParsing
        }
        $extractDir = Join-Path $tmp "src"
        Expand-Archive -LiteralPath $zipFile -DestinationPath $extractDir -Force

        # В релизном архиве extension/ лежит прямо в корне, в архиве ветки - внутри подпапки repo-main/
        $srcRoot = $extractDir
        if (-not (Test-Path -LiteralPath (Join-Path $srcRoot "extension\manifest.json"))) {
            $topDir = Get-ChildItem -LiteralPath $extractDir -Directory | Select-Object -First 1
            if ($topDir) { $srcRoot = $topDir.FullName }
        }

        $newManifest = Join-Path $srcRoot "extension\manifest.json"
        $newVer = Get-ManifestVersion $newManifest
        if (-not $newVer) { return @{ ok = $false; updated = $false; message = "В пакете обновления не найдена папка extension." } }
        if ($newVer -eq $oldVer) {
            return @{ ok = $true; updated = $false; oldVersion = $oldVer; newVersion = $newVer; message = "Установлена актуальная версия ($oldVer)." }
        }

        Copy-Item -Path (Join-Path $srcRoot "extension\*") -Destination (Join-Path $projectRoot "extension") -Recurse -Force
        foreach ($updFile in @("host.ps1", "auto-pull.ps1", "install.ps1")) {
            $candidate = Join-Path $srcRoot "updater\$updFile"
            if (Test-Path -LiteralPath $candidate) {
                Copy-Item -LiteralPath $candidate -Destination (Join-Path $projectRoot "updater\$updFile") -Force
            }
        }
        $srcLabel = if ($fromRelease) { "релиза" } else { "GitHub" }
        return @{ ok = $true; updated = $true; oldVersion = $oldVer; newVersion = $newVer; message = "Обновлено из $srcLabel до версии $newVer." }
    } catch {
        return @{ ok = $false; updated = $false; message = "Не удалось скачать обновление: $($_.Exception.Message)" }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

try {
    $head = Read-Exact 4
    if ($null -eq $head) { exit 0 }
    $len = [BitConverter]::ToInt32($head, 0)
    $bodyBytes = Read-Exact $len
    if ($null -eq $bodyBytes) { exit 0 }
    $msg = [Text.Encoding]::UTF8.GetString($bodyBytes) | ConvertFrom-Json

    if ($msg.action -eq "ping") {
        $gitOk = [bool](Get-Command git -CommandType Application -ErrorAction SilentlyContinue)
        $hasGitDir = Test-Path -LiteralPath (Join-Path $projectRoot ".git")
        Send-Reply @{
            ok = $true
            alive = $true
            hasGit = $gitOk
            isGitRepo = $hasGitDir
            version = (Get-ManifestVersion $manifestPath)
            projectRoot = $projectRoot
        }
        exit 0
    }

    if ($msg.action -eq "update") {
        $branch = if ($msg.branch) { [string]$msg.branch } else { "main" }
        $repoUrl = if ($msg.repoUrl) { [string]$msg.repoUrl } else { "" }
        $oldVer = Get-ManifestVersion $manifestPath
        $isGitRepo = Test-Path -LiteralPath (Join-Path $projectRoot ".git")
        $gitOk = [bool](Get-Command git -CommandType Application -ErrorAction SilentlyContinue)

        if ($isGitRepo -and $gitOk) {
            if ($repoUrl) {
                $remote = Run-Git @("remote", "get-url", "origin")
                if ($remote.Code -ne 0) {
                    $null = Run-Git @("remote", "add", "origin", $repoUrl)
                }
            }
            $remoteCheck = Run-Git @("remote", "get-url", "origin")
            if ($remoteCheck.Code -ne 0 -or -not $remoteCheck.Out) {
                Send-Reply @{ ok = $false; updated = $false; message = "Не указан адрес GitHub-репозитория. Впишите его в настройках." }
                exit 0
            }

            $beforeHash = (Run-Git @("rev-parse", "HEAD")).Out
            $fetch = Run-Git @("fetch", "origin", $branch)
            if ($fetch.Code -ne 0) {
                Send-Reply @{ ok = $false; updated = $false; message = "Не удалось связаться с GitHub: $($fetch.Err)" }
                exit 0
            }

            $targetHash = (Run-Git @("rev-parse", "FETCH_HEAD")).Out
            if ($beforeHash -eq $targetHash) {
                Send-Reply @{ ok = $true; updated = $false; oldVersion = $oldVer; newVersion = $oldVer; message = "Установлена последняя версия ($oldVer)." }
                exit 0
            }

            $pull = Run-Git @("pull", "--ff-only", "origin", $branch)
            if ($pull.Code -ne 0) {
                # Если локальных коммитов впереди origin нет, сбрасываем случайные локальные расхождения (CRLF/кэш)
                $ahead = Run-Git @("rev-list", "origin/$branch..HEAD", "--count")
                if ($ahead.Code -eq 0 -and $ahead.Out -eq "0") {
                    $reset = Run-Git @("reset", "--hard", "origin/$branch")
                    if ($reset.Code -ne 0) {
                        Send-Reply @{ ok = $false; updated = $false; message = "Не удалось применить обновление: $($reset.Err)" }
                        exit 0
                    }
                } else {
                    Send-Reply @{ ok = $false; updated = $false; message = "Не удалось автоматически применить обновление (есть локальные коммиты): $($pull.Err)" }
                    exit 0
                }
            }

            $newVer = Get-ManifestVersion $manifestPath
            Send-Reply @{
                ok = $true
                updated = $true
                oldVersion = $oldVer
                newVersion = $newVer
                message = "Обновлено с GitHub: версия $newVer."
            }
            exit 0
        }

        if ($repoUrl) {
            Send-Reply (Update-ViaReleaseZip -repoUrl $repoUrl -branch $branch)
            exit 0
        }

        Send-Reply @{
            ok = $false
            updated = $false
            message = "Укажите адрес репозитория GitHub в настройках расширения."
        }
        exit 0
    }

    Send-Reply @{ ok = $false; message = "Неизвестная команда обновлятора." }
} catch {
    Send-Reply @{ ok = $false; message = "Ошибка обновлятора: $($_.Exception.Message)" }
}

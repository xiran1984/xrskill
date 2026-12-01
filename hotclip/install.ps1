#requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Codex', 'ClaudeCode', 'AgentSkills')]
    [string]$Agent = 'Codex',
    [string]$SkillsDir,
    [string]$ModelsDir,
    [switch]$SkipRuntime
)
$ErrorActionPreference = 'Stop'

function Test-MediaTool([string]$Name, [string]$RuntimeDir) {
    $override = [Environment]::GetEnvironmentVariable("XR_HOTCLIP_$($Name.ToUpperInvariant())")
    if ($override) {
        return (Test-Path -LiteralPath $override -PathType Leaf)
    }
    $bundled = Join-Path $RuntimeDir "bin/$Name.exe"
    return (Test-Path -LiteralPath $bundled -PathType Leaf) -or
        [bool](Get-Command -Name "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue)
}

function Install-MediaTools([string]$RuntimeDir) {
    foreach ($name in @('ffmpeg', 'ffprobe')) {
        $setting = "XR_HOTCLIP_$($name.ToUpperInvariant())"
        $value = [Environment]::GetEnvironmentVariable($setting)
        if ($value -and -not (Test-Path -LiteralPath $value -PathType Leaf)) {
            throw "The configured $setting executable does not exist: $value"
        }
    }
    if ((Test-MediaTool 'ffmpeg' $RuntimeDir) -and (Test-MediaTool 'ffprobe' $RuntimeDir)) { return }
    $curlExe = (Get-Command -Name curl.exe -CommandType Application -All | Select-Object -First 1).Source
    $hash = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
    $urls = @(
        'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
        'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
    )
    $archive = Join-Path ([IO.Path]::GetTempPath()) ("hotclip-ffmpeg-" + [guid]::NewGuid().ToString('N') + '.zip')
    $downloaded = $false
    try {
        foreach ($url in $urls) {
            Write-Host "Downloading FFmpeg and FFprobe from $url"
            & $curlExe --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 1 --connect-timeout 20 --max-time 180 --output $archive $url
            if ($LASTEXITCODE -eq 0 -and (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ieq $hash) {
                $downloaded = $true
                break
            }
        }
        if (-not $downloaded) { throw 'FFmpeg 9.1 download or SHA-256 verification failed. Supply FFmpeg and FFprobe on PATH and retry.' }
        $bin = Join-Path $RuntimeDir 'bin'
        New-Item -ItemType Directory -Path $bin -Force | Out-Null
        $zip = [IO.Compression.ZipFile]::OpenRead($archive)
        try {
            foreach ($name in @('ffmpeg', 'ffprobe')) {
                if (Test-MediaTool $name $RuntimeDir) { continue }
                $entries = @($zip.Entries | Where-Object { $_.FullName -like "*/bin/$name.exe" })
                if ($entries.Count -ne 1) { throw "Unexpected $name entry in the FFmpeg package." }
                $target = Join-Path $bin "$name.exe"
                $partial = "$target.$([guid]::NewGuid().ToString('N')).part"
                try {
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $partial)
                    if (-not (Test-Path -LiteralPath $target)) { [IO.File]::Move($partial, $target) }
                } finally {
                    if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial }
                }
            }
        } finally { $zip.Dispose() }
    } finally {
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
    }
}

if (-not $IsWindows) { throw 'Use INSTALL.md for manual setup on your platform.' }
$sourceSkill = (Resolve-Path -LiteralPath $PSScriptRoot).Path
if (-not (Select-String -LiteralPath (Join-Path $sourceSkill 'SKILL.md') -Pattern '^name:\s+hotclip\s*$' -Quiet)) {
    throw 'Expected the hotclip SKILL.md beside this installer.'
}
$profileDir = [Environment]::GetFolderPath('UserProfile')
if (-not $SkillsDir) {
    if ($Agent -eq 'ClaudeCode') {
        $claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $profileDir '.claude' }
        $SkillsDir = Join-Path $claudeDir 'skills'
    } else {
        $SkillsDir = Join-Path $profileDir '.agents/skills'
        if ($Agent -eq 'Codex') {
            $legacyHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $profileDir '.codex' }
            $legacy = Join-Path $legacyHome 'skills/hotclip/SKILL.md'
            if (Test-Path -LiteralPath $legacy) {
                Write-Output "HotClip is already installed for Codex at $(Split-Path -LiteralPath $legacy)."
                return
            }
        }
    }
}
$root = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($SkillsDir, (Get-Location).ProviderPath))
$dest = Join-Path $root 'hotclip'
if (Test-Path -LiteralPath $dest) {
    if (Test-Path -LiteralPath (Join-Path $dest 'SKILL.md') -PathType Leaf) {
        Write-Output "HotClip is already installed at $dest."
        return
    }
    throw "An existing path blocks the installation: $dest"
}
if (-not $SkipRuntime) {
    $node = Get-Command -Name node.exe -CommandType Application -All -ErrorAction SilentlyContinue | Select-Object -First 1
    $npm = Get-Command -Name npm.cmd -CommandType Application -All -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node -or -not $npm) { throw 'Node.js 22 or newer with npm must be available.' }
    $major = & $node.Source -p 'process.versions.node.split(".")[0]'
    if ($LASTEXITCODE -ne 0 -or [int]$major -lt 22) { throw "Node.js 22 or newer is required. Resolved: $($node.Source)" }
}
New-Item -ItemType Directory -Path $root -Force | Out-Null
$stageName = '.hotclip-install-' + [guid]::NewGuid().ToString('N')
$stage = (New-Item -ItemType Directory -Path (Join-Path $root $stageName)).FullName
try {
    foreach ($name in @('agents', 'references', 'scripts', 'INSTALL.md', 'install.ps1')) {
        Copy-Item -LiteralPath (Join-Path $sourceSkill $name) -Destination $stage -Recurse
    }
    $engine = (New-Item -ItemType Directory -Path (Join-Path $stage 'engine')).FullName
    foreach ($name in @('src', 'resources', 'LICENSE', 'package.json', 'package-lock.json', 'tsconfig.json')) {
        Copy-Item -LiteralPath (Join-Path $sourceSkill "engine/$name") -Destination $engine -Recurse
    }
    if (-not $SkipRuntime) {
        $data = if ($env:XR_HOTCLIP_DATA) { [IO.Path]::GetFullPath($env:XR_HOTCLIP_DATA) }
            else { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'XrHotClip' }
        Install-MediaTools $data
        $setup = @{ DataDir = $data }
        if ($ModelsDir) {
            $setup.ModelsDir = $ModelsDir
        } elseif ((Join-Path $data 'models') -match '[^\x20-\x7e]' -and
                   -not (Test-Path -LiteralPath (Join-Path $data 'settings.json'))) {
            $common = [Environment]::GetFolderPath('CommonDocuments')
            if (-not $common -or $common -match '[^\x20-\x7e]') { throw 'Supply -ModelsDir with a writable ASCII-only path.' }
            $setup.ModelsDir = Join-Path $common 'HotClip/models'
        }
        & (Join-Path $stage 'scripts/bootstrap.ps1') @setup | Out-Host
        $doctor = & $node.Source (Join-Path $stage 'scripts/hotclip.cjs') doctor | ConvertFrom-Json
        $code = $LASTEXITCODE
        $failed = @($doctor.checks | Where-Object status -eq 'fail')
        if ($code -ne 0 -or $failed.Count) {
            $failed | Format-Table name, detail -AutoSize | Out-Host
            throw "HotClip doctor failed with exit code $code using $($node.Source)."
        }
    }
    Copy-Item -LiteralPath (Join-Path $sourceSkill 'SKILL.md') -Destination $stage
    if ((Split-Path -LiteralPath $stage) -ne $root -or
        (Split-Path -LiteralPath $dest) -ne $root -or (Test-Path -LiteralPath $dest)) {
        throw "The skill install destination changed: $dest"
    }
    Rename-Item -LiteralPath $stage -NewName 'hotclip'
    Write-Output "Installed HotClip at $dest."
    Write-Output 'Start a new agent session and invoke hotclip.'
} finally {
    if ((Test-Path -LiteralPath $stage -PathType Container) -and
        (Split-Path -LiteralPath $stage) -eq $root -and
        [IO.Path]::GetFileName($stage) -eq $stageName) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

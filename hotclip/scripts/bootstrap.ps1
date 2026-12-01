param([string]$HotClipInstall, [string]$ExistingModels, [string]$DataDir, [string]$ModelsDir, [switch]$SkipNpm)
$ErrorActionPreference = 'Stop'
$engine = Join-Path $PSScriptRoot '../engine'
if (-not $DataDir) { $DataDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'XrHotClip' }
if (-not $ModelsDir) { $ModelsDir = Join-Path $DataDir "models" }
else {
    $settingsPath = Join-Path $DataDir "settings.json"
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    $settings = @{}
    if (Test-Path -LiteralPath $settingsPath) {
        $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json -AsHashtable
        if ($settings.modelsDir -ne $ModelsDir) {
            $backup = $settingsPath + "." + (Get-Date -Format yyyyMMddHHmmssfff) + ".bak"
            Copy-Item -LiteralPath $settingsPath -Destination $backup
        }
    }
    $settings.modelsDir = [IO.Path]::GetFullPath($ModelsDir)
    $settings | ConvertTo-Json | Set-Content -LiteralPath $settingsPath -Encoding utf8NoBOM
    if ((Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).modelsDir -ne $settings.modelsDir) {
        throw "The model path was not applied."
    }
}
if (-not $SkipNpm) {
    $npm = (Get-Command -Name npm.cmd -CommandType Application -All | Select-Object -First 1).Source
    $oldOnnxInstall = $env:ONNXRUNTIME_NODE_INSTALL
    try {
        $env:ONNXRUNTIME_NODE_INSTALL = 'skip'
        & $npm ci --prefix $engine --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "$npm ci failed with exit code $LASTEXITCODE" }
    } finally { $env:ONNXRUNTIME_NODE_INSTALL = $oldOnnxInstall }
}
if ($HotClipInstall) {
    $unpacked = Join-Path $HotClipInstall 'resources/app.asar.unpacked/node_modules'
    $bin = Join-Path $DataDir 'bin'
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $unpacked 'ffmpeg-static/ffmpeg.exe') -Destination $bin
    Copy-Item -LiteralPath (Join-Path $unpacked '@ffprobe-installer/win32-x64/ffprobe.exe') -Destination $bin
}
if ($ExistingModels) {
    $files = @(
        'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.int8.onnx',
        'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tokens.txt',
        'emotion-ferplus-8/model.onnx', 'silero-vad-v6/model.onnx',
        'transnetv2-onnx/model.onnx', 'yunet-2023mar/model.onnx'
    )
    foreach ($relative in $files) {
        $source = Join-Path $ExistingModels $relative
        if (Test-Path -LiteralPath $source -PathType Leaf) {
            $destination = Join-Path $ModelsDir $relative
            New-Item -ItemType Directory -Path (Split-Path -LiteralPath $destination) -Force | Out-Null
            if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
                Copy-Item -LiteralPath $source -Destination $destination
            }
        }
    }
}
Write-Output $DataDir

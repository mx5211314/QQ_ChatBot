$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '没有找到 Node.js。请安装 Node.js 24 或更高版本后重试。'
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.env'))) {
    Write-Host '请先运行同目录下的“配置机器人.ps1”，填写 QQ 和模型配置。'
    exit 1
}
& node (Join-Path $PSScriptRoot 'start.mjs')
exit $LASTEXITCODE

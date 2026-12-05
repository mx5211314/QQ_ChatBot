param([switch]$Force)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$configPath = Join-Path $PSScriptRoot '.env'
if ((Test-Path -LiteralPath $configPath) -and -not $Force) {
    Write-Host '已有 .env。请直接编辑它；如需重新配置，请加 -Force 参数。'
    exit 1
}

function Read-SecretText([string]$Prompt) {
    $secureValue = Read-Host $Prompt -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

function Quote-Env([string]$Value) {
    if ($Value.Contains([string][char]13) -or $Value.Contains([string][char]10) -or $Value.Contains("'")) {
        throw '输入值不能包含换行或单引号。'
    }
    return "'" + $Value + "'"
}

Write-Host 'QQ AI 单聊机器人配置。密钥只保存在本机 .env，不会显示到屏幕上。'
$botAppId = Read-Host 'QQ 机器人的 AppID'
$botSecret = Read-SecretText 'QQ 机器人的 AppSecret'
$aiBaseUrl = Read-Host '模型 API Base URL（直接回车使用 https://api.openai.com/v1）'
if ([string]::IsNullOrWhiteSpace($aiBaseUrl)) { $aiBaseUrl = 'https://api.openai.com/v1' }
$apiStyleChoice = Read-Host 'API 格式：1=Responses，2=Chat Completions（直接回车选 1）'
if ($apiStyleChoice -notin @('', '1', '2')) { throw 'API 格式请选择 1 或 2。' }
$apiStyle = if ($apiStyleChoice -eq '2') { 'chat-completions' } else { 'responses' }
$modelApiKey = Read-SecretText '模型 API Key'
$modelName = Read-Host '模型名称（填写你的 API 实际可用的名称）'
if ($botAppId -notmatch '^\d+$') { throw 'AppID 需要填写数字。' }
if ([string]::IsNullOrWhiteSpace($botSecret) -or [string]::IsNullOrWhiteSpace($modelApiKey) -or [string]::IsNullOrWhiteSpace($modelName)) {
    throw 'AppSecret、API Key 和模型名称不能为空。'
}
$configLines = @(
    ('QQ_APP_ID=' + (Quote-Env $botAppId)),
    ('QQ_APP_SECRET=' + (Quote-Env $botSecret)),
    ('AI_API_STYLE=' + (Quote-Env $apiStyle)),
    ('AI_BASE_URL=' + (Quote-Env $aiBaseUrl)),
    ('AI_API_KEY=' + (Quote-Env $modelApiKey)),
    ('AI_MODEL=' + (Quote-Env $modelName)),
    'QQ_ALLOWED_OPENIDS=', 'HISTORY_TURNS=12', 'SAVE_HISTORY=1',
    'MAX_CONTEXT_CHARS=18000', 'AI_TIMEOUT_MS=90000'
)
[IO.File]::WriteAllLines($configPath, $configLines, [Text.UTF8Encoding]::new($false))
Write-Host '配置已写入 .env。正在检查格式……'
& node (Join-Path $PSScriptRoot 'start.mjs') --check
exit $LASTEXITCODE

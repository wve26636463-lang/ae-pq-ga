param([Parameter(Mandatory)][ValidateSet('fund','attach','first-approve','first-meta','rotate','second-approve','second-meta','low-fee-approve','low-fee-meta')][string[]]$Steps)
$ErrorActionPreference = 'Stop'
$api = 'https://testnet.aeternity.io/v3'
function Read-Node($route) {
    $json = curl.exe -fsS --retry 2 --max-time 20 "$api/$route"
    if ($LASTEXITCODE -ne 0) { throw "Query failed for $route" }
    $json | ConvertFrom-Json
}
if ((Read-Node 'status').network_id -ne 'ae_uat') { throw 'Wrong network' }
if ('attach' -in $Steps -or 'fund' -in $Steps) {
    $base = if ($env:AE_WALLET_DIR) { $env:AE_WALLET_DIR } else { Join-Path $PSScriptRoot '.testwallet' }
    node "$PSScriptRoot/attach-backup.cjs" (Join-Path $base 'attach.json')
    if ($LASTEXITCODE -ne 0) { throw 'Funding and attach require a verified first-generation backup.' }
}
foreach ($step in $Steps) {
    $walletDir = if ($env:AE_WALLET_DIR) { $env:AE_WALLET_DIR } else { Join-Path $PSScriptRoot '.testwallet' }
    $receiptDir = if ($env:AE_RECEIPT_DIR) { $env:AE_RECEIPT_DIR } else { $PSScriptRoot }
    $file = Join-Path $walletDir "$step.json"
    $receipt = Join-Path $receiptDir "$step-receipt.json"
    $reply = curl.exe --fail-with-body -sS --max-time 25 -H 'Content-Type: application/json' --data-binary "@$file" "$api/transactions"
    if ($LASTEXITCODE -ne 0) { throw "Submission failed for ${step}: $reply" }
    $txHash = ($reply | ConvertFrom-Json).tx_hash
    if ($txHash -notmatch '^th_') { throw "Missing transaction hash for $step" }
    Write-Output "$step submitted $txHash"
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $tx = Read-Node "transactions/$txHash"
    } while ($tx.block_height -lt 0 -and [DateTime]::UtcNow -lt $deadline)
    if ($tx.block_height -lt 0) { throw "Pending $txHash" }
    $info = if ($step -ne 'fund') { Read-Node "transactions/$txHash/info" }
    @{transaction=$tx; info=$info} | ConvertTo-Json -Depth 20 | Set-Content -Encoding utf8NoBOM $receipt
    Write-Output "$step confirmed $($tx.block_height) $($tx.block_hash)"
    if ($info.call_info -and $info.call_info.return_type -ne 'ok') { throw "Call failed, inspect $receipt" }
    if ($info.ga_info -and ($info.ga_info.return_type -ne 'ok' -or $info.ga_info.inner_object.result -eq 'error')) { throw "GA failed, inspect $receipt" }
}

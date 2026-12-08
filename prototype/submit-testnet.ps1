param([Parameter(Mandatory)][ValidateSet('fund','attach','first-approve','first-meta','rotate','second-approve','second-meta')][string[]]$Steps)
$ErrorActionPreference = 'Stop'
$api = 'https://testnet.aeternity.io/v3'
if ((Invoke-RestMethod "$api/status").network_id -ne 'ae_uat') { throw 'Wrong network' }
foreach ($step in $Steps) {
    $file = Join-Path $PSScriptRoot ".testwallet/$step.json"
    $receipt = Join-Path $PSScriptRoot "$step-receipt.json"
    $txHash = (Invoke-RestMethod "$api/transactions" -Method Post -ContentType application/json -InFile $file).tx_hash
    Write-Output "$step submitted $txHash"
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $tx = Invoke-RestMethod "$api/transactions/$txHash"
    } while ($tx.block_height -lt 0 -and [DateTime]::UtcNow -lt $deadline)
    if ($tx.block_height -lt 0) { throw "Pending $txHash" }
    $info = if ($step -ne 'fund') { Invoke-RestMethod "$api/transactions/$txHash/info" }
    @{transaction=$tx; info=$info} | ConvertTo-Json -Depth 20 | Set-Content -Encoding utf8NoBOM $receipt
    Write-Output "$step confirmed $($tx.block_height) $($tx.block_hash)"
    if ($info.call_info -and $info.call_info.return_type -ne 'ok') { throw "Call failed, inspect $receipt" }
    if ($info.ga_info -and ($info.ga_info.return_type -ne 'ok' -or $info.ga_info.inner_object.result -eq 'error')) { throw "GA failed, inspect $receipt" }
}

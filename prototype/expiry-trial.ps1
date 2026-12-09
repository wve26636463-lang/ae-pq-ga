param([Parameter(Mandatory)][string]$EvidenceFile)
$ErrorActionPreference='Stop'
$api='https://testnet.aeternity.io/v3'
$cli=Join-Path $PSScriptRoot 'wallet.cjs'
$store=if ($env:AE_WALLET_DIR) { $env:AE_WALLET_DIR } else { Join-Path $PSScriptRoot '.testwallet' }
$jobFile=Join-Path $store 'transfer.json'
$job=Get-Content -Raw $jobFile | ConvertFrom-Json
if ($job.value -ne '0.001' -or $job.txs.Count -ne 2) { throw 'Expected a prepared 0.001 AE expiry trial' }
if (Test-Path -LiteralPath $EvidenceFile) { throw 'Choose a new evidence file' }

function Wallet {
    $message = node $cli @args | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Wallet $args failed" }
    $message
}
function Hashes($output) {
    [regex]::Matches($output,'th_[1-9A-HJ-NP-Za-km-z]+') | ForEach-Object Value
}
function Get-Public($route) {
    $line=curl.exe -fsS --retry 2 --max-time 20 "$api/$route"
    if ($LASTEXITCODE -ne 0) { throw "Query failed for $route" }
    $line | ConvertFrom-Json
}
function Get-Balance {
    $reply=curl.exe -sS --max-time 15 -w "`n%{http_code}" "$api/accounts/$($job.destination)"
    if ($LASTEXITCODE -ne 0) { throw 'Balance query failed' }
    if ($reply[-1] -eq '404') { return 0L }
    if ($reply[-1] -ne '200') { throw "Balance query HTTP $($reply[-1])" }
    ($reply[0] | ConvertFrom-Json).balance
}

$oldApprove = Hashes (Wallet approve-only)
$before = Get-Balance
if ($before -ne 0) { throw 'Use an unused recipient for this trial' }
Write-Output "Confirmed old approval $oldApprove. Waiting for height above $($job.expiry)."
do {
    $height=(Get-Public 'status').top_block_height
    if ($height -le $job.expiry) { Start-Sleep -Seconds 15 }
} while ($height -le $job.expiry)
$oldResume = (node $cli resume 2>&1 | Out-String)
if ($LASTEXITCODE -eq 0 -or $oldResume -notmatch 'Operation expired before broadcast') {
    throw "Expected local expiry rejection. $oldResume"
}
$expiredBalance = Get-Balance
$expiredState = Wallet status
if ($expiredBalance -ne $before) { throw 'Expired transfer changed the balance' }
$original=(Get-FileHash -LiteralPath $jobFile).Hash
$env:AE_WALLET_RETRY_STOP='after-draft'
try {
    $stop=(node $cli retry-expired 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 91 -or $stop -notmatch 'Injected process exit') { throw "Expected injection. $stop" }
} finally { Remove-Item Env:AE_WALLET_RETRY_STOP }
if ((Get-FileHash -LiteralPath $jobFile).Hash -ne $original) { throw 'Original operation lost after exit' }
Write-Output 'Old approval expired and original operation survived the injected exit.'
$replacement=Wallet retry-expired
$newHashes=@(Hashes $replacement)
if ($newHashes.Count -ne 2 -or $newHashes[0] -eq $oldApprove) { throw 'Expected a distinct replacement' }
Write-Output (Wallet resume)
$accepted = Get-Balance
$acceptedState = Wallet status
$duplicate = Wallet resume
$afterRepeat = Get-Balance
$repeatState = Wallet status
if ($accepted - $before -ne 1000000000000000 -or $afterRepeat -ne $accepted -or $repeatState -ne $acceptedState) {
    throw 'Expected one transfer and no repeated signing or authorization'
}
@{
    old_approval=Get-Public "transactions/$oldApprove"
    old_expiry=$job.expiry
    observed_height=$height
    old_resume=$oldResume.Trim()
    crash_test=$stop.Trim()
    new_approval=Get-Public "transactions/$($newHashes[0])"
    new_approval_info=Get-Public "transactions/$($newHashes[0])/info"
    new_transfer=Get-Public "transactions/$($newHashes[1])"
    new_transfer_info=Get-Public "transactions/$($newHashes[1])/info"
    balance_before=$before
    balance_after_expiry=$expiredBalance
    balance_after_transfer=$accepted
    balance_after_repeat=$afterRepeat
    expired_policy=$expiredState.Trim()
    final_policy=$acceptedState.Trim()
    repeat_output=$duplicate.Trim()
} | ConvertTo-Json -Depth 20 | Set-Content -Encoding utf8NoBOM -LiteralPath $EvidenceFile
Write-Output "Confirmed exactly one transfer $($newHashes[1])."

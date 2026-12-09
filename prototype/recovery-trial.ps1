param([Parameter(Mandatory)][string]$TrialName,[switch]$ResumeTrial,[int]$Port=18765)
$ErrorActionPreference='Stop'
if ($TrialName -notmatch '^[a-z0-9-]+$') { throw 'Use a simple new trial name' }
$trial = Join-Path $PSScriptRoot ".testwallet/$TrialName"
if (!$ResumeTrial) { New-Item -ItemType Directory $trial | Out-Null }
$trial = (Resolve-Path $trial).Path
if (!$ResumeTrial) { New-Item -ItemType Directory "$trial/authority","$trial/witness","$trial/backup","$trial/credentials","$trial/receipts" | Out-Null }
$env:AE_LEAF_WITNESS_DB = Join-Path $trial 'witness/witness.db'
$env:AE_WALLET_DIR = Join-Path $trial 'original'
$env:AE_RECEIPT_DIR = Join-Path $trial 'receipts'
$env:AE_LEAF_URL = "http://127.0.0.1:$Port"
$env:AE_LEAF_TOKEN_FILE = Join-Path $trial 'credentials/service-token.txt'
$env:AE_WALLET_RECOVERY_KEY_FILE = Join-Path $trial 'credentials/backup-key.bin'
$env:AE_WALLET_BACKUP_DIR = Join-Path $trial 'backup'
$db = Join-Path $trial 'authority/index.db'
$authority = Join-Path $PSScriptRoot 'leaf_authority.py'
if ($ResumeTrial) {
    $env:AE_LEAF_AUTHORITY = (python -c "import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute('SELECT id FROM identity').fetchone()[0])" $db)
} else {
    $env:AE_LEAF_AUTHORITY = (python $authority init $db $env:AE_LEAF_TOKEN_FILE)
}
if ($LASTEXITCODE -ne 0) { throw 'Allocator initialization failed' }
if (!$ResumeTrial) { python -c "from pathlib import Path; import os,secrets; Path(os.environ['AE_WALLET_RECOVERY_KEY_FILE']).open('xb').write(secrets.token_bytes(32))" }
if ($LASTEXITCODE -ne 0) { throw 'Recovery key creation failed' }
$serverArgs = @(('"{0}"' -f $authority),'serve',('"{0}"' -f $db),('"{0}"' -f $env:AE_LEAF_TOKEN_FILE),'--port',"$Port")
$server = Start-Process python -ArgumentList $serverArgs -WindowStyle Hidden -PassThru
$api='https://testnet.aeternity.io/v3'

function Wallet {
    node "$PSScriptRoot/wallet.cjs" @args
    if ($LASTEXITCODE -ne 0) { throw 'Wallet command failed' }
}
function Read-Public($route) {
    $json = curl.exe -fsS --retry 2 --max-time 18 "$api/$route"
    if ($LASTEXITCODE -ne 0) { throw "Query failed for $route" }
    $json
}
function Save-PublicReceipt($hash,$name) {
    $tx = Read-Public "transactions/$hash"
    $info = Read-Public "transactions/$hash/info"
    "{`"transaction`":$tx,`"info`":$info}" | Set-Content "$env:AE_RECEIPT_DIR/$name-receipt.json"
}
function Wait-KeyBlockAfter($hash) {
    $included=(Read-Public "transactions/$hash" | ConvertFrom-Json).block_height
    $deadline=[datetime]::UtcNow.AddMinutes(25)
    while ((Read-Public 'status' | ConvertFrom-Json).top_block_height -le $included) {
        if ([datetime]::UtcNow -gt $deadline) {throw 'Timed out waiting for a confirming key block'}
        Start-Sleep -Seconds 6
    }
}
function Restore-Once($backup,$ga) {
    $file=Join-Path $env:AE_WALLET_DIR 'wallet.db'
    if ((Test-Path $file) -and ((python -c "import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute('SELECT count(*) FROM keys').fetchone()[0])" $file) -gt 0)) { return }
    Wallet recover-portable $backup $ga
}

try {
    Start-Sleep -Seconds 1
    $initMode = if ($ResumeTrial) {'addresses'} else {'init'}
    $init = (node "$PSScriptRoot/live.cjs" $initMode | Out-String)
    if ($LASTEXITCODE -ne 0) { throw 'Isolated wallet initialization failed' }
    Write-Output $init
    $owner = [regex]::Match($init,"owner: '([^']+)'").Groups[1].Value
    $relay = [regex]::Match($init,"relay: '([^']+)'").Groups[1].Value
    $recipient = [regex]::Match($init,"recipient: '([^']+)'").Groups[1].Value
    if (!$owner -or !$relay -or !$recipient) { throw 'Missing isolated account public addresses' }
    if (!$ResumeTrial) {
    $funding = curl.exe -fsS --max-time 25 -X POST "https://faucet.aepps.com/account/$relay"
    if ($LASTEXITCODE -ne 0) { throw 'Testnet faucet request failed' }
    $funding | Set-Content "$env:AE_RECEIPT_DIR/faucet.json"
    $faucetHash = ($funding | ConvertFrom-Json).tx_hash
    Write-Output "faucet submitted $faucetHash"
    $height = -1
    foreach ($attempt in 1..35) {
        Start-Sleep -Seconds 3
        $receipt = curl.exe -sS --max-time 10 "$api/transactions/$faucetHash" | ConvertFrom-Json
        if ($null -ne $receipt.block_height -and $receipt.block_height -ge 0) { $height=$receipt.block_height; break }
    }
    if ($height -lt 0) { throw 'Faucet funding remains pending' }
    & "$PSScriptRoot/submit-testnet.ps1" -Steps fund,attach
    }
    $attach = (Get-Content -Raw "$env:AE_RECEIPT_DIR/attach-receipt.json" | ConvertFrom-Json).transaction.hash
    Wait-KeyBlockAfter $attach
    $env:AE_WALLET_DIR = Join-Path $trial 'epoch-zero-restore'
    Restore-Once "$env:AE_WALLET_BACKUP_DIR/lms0.ae-backup" $owner
    if (!(Test-Path "$env:AE_WALLET_DIR/transfer.json")) { Wallet prepare $recipient 0.001 }
    $first = Wallet resume | Out-String
    $initialHashes = [regex]::Matches($first,'th_[1-9A-HJ-NP-Za-km-z]+')
    if ($initialHashes.Count -ne 2) {throw 'Missing epoch-zero receipts'}
    Save-PublicReceipt $initialHashes[0].Value 'epoch-zero-approve'
    Save-PublicReceipt $initialHashes[1].Value 'epoch-zero-meta'
    if (!(Test-Path "$trial/succession-restore/transfer.json") -and (Read-Public "accounts/$recipient" | ConvertFrom-Json).balance -ne 1000000000000000) {throw 'Epoch-zero transfer missing'}
    Write-Output "Restored first root paid 0.001 test AE $($initialHashes[1].Value)"
    $env:AE_WALLET_DIR = Join-Path $trial 'original'
    if (!(Test-Path "$env:AE_WALLET_DIR/transfer.json")) { Wallet rotate }
    $op = Get-Content -Raw "$env:AE_WALLET_DIR/transfer.json" | ConvertFrom-Json
    if (!(Test-Path -LiteralPath $op.backup)) { throw 'Backup was not created before broadcasting' }
    $signedJob = (Get-FileHash "$env:AE_WALLET_DIR/transfer.json").Hash
    if (!(Test-Path "$env:AE_RECEIPT_DIR/rotate-receipt.json")) {
    $env:AE_WALLET_ROTATE_STOP = 'before-post'
    try {
        $failure = node "$PSScriptRoot/wallet.cjs" resume 2>&1 | Out-String
        if ($LASTEXITCODE -ne 92 -or $failure -notmatch 'Injected connection failure') { throw "Expected injected failure. $failure" }
    } finally { Remove-Item Env:AE_WALLET_ROTATE_STOP }
    if ((Get-FileHash "$env:AE_WALLET_DIR/transfer.json").Hash -ne $signedJob) { throw 'Saved rotation changed after failed transmission' }
    }
    $rotation = Wallet resume | Out-String
    Write-Output $rotation
    $rotate = [regex]::Match($rotation,'th_[1-9A-HJ-NP-Za-km-z]+').Value
    if (!$rotate) { throw 'Missing rotate transaction hash' }
    Save-PublicReceipt $rotate 'rotate'
    Wait-KeyBlockAfter $rotate
    $env:AE_WALLET_DIR = Join-Path $trial 'replacement'
    Restore-Once $op.backup $owner
    if (!(Test-Path "$env:AE_WALLET_DIR/transfer.json")) {
        # This GA was created exclusively by this trial. Simulate committed grants with
        # lost responses in its disposable witness; normal payment/rotation are then exhausted.
        $env:AE_LEAF_OWNER=$owner
        $public = python "$PSScriptRoot/testwallet.py" status lms1 | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $public.policy -ne 2) { throw 'Expected isolated v2 epoch 1' }
        $fingerprint = python -c "import hashlib,sys; print(hashlib.sha256(bytes.fromhex(sys.argv[1])).hexdigest())" "$($public.ident)$($public.root)"
        python -c "import sqlite3,sys; from pathlib import Path; w=sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=rw',uri=True); cur=w.execute('UPDATE grants SET next=31 WHERE public_id=? AND owner=? AND next<=31',(sys.argv[2],sys.argv[3])); assert cur.rowcount==1; w.commit()" $env:AE_LEAF_WITNESS_DB $fingerprint $owner
        if ($LASTEXITCODE -ne 0) { throw 'Trial exhaustion fixture failed' }
        $exhausted=python "$PSScriptRoot/testwallet.py" status lms1 | ConvertFrom-Json
        if ($exhausted.remaining -ne 0) {throw 'Expected zero ordinary positions'}
        $exhausted | ConvertTo-Json | Set-Content "$env:AE_RECEIPT_DIR/exhausted.json"
        Wallet succession
    }
    $rescueJob=Get-Content -Raw "$env:AE_WALLET_DIR/transfer.json" | ConvertFrom-Json
    $rescueOutput=Wallet resume | Out-String
    $succession=[regex]::Match($rescueOutput,'th_[1-9A-HJ-NP-Za-km-z]+').Value
    Save-PublicReceipt $succession 'succession'
    Wait-KeyBlockAfter $succession
    $env:AE_WALLET_DIR=Join-Path $trial 'succession-restore'
    Restore-Once $rescueJob.backup $owner
    $before = curl.exe -sS --max-time 15 "$api/accounts/$recipient"
    $before | Set-Content "$env:AE_RECEIPT_DIR/recipient-before.json"
    if (!(Test-Path "$env:AE_WALLET_DIR/transfer.json")) {
        if (($before | ConvertFrom-Json).balance -ne 1000000000000000) { throw 'Expected epoch-zero payment' }
        Wallet prepare $recipient 0.001
    }
    $transfer = Wallet resume | Out-String
    Write-Output $transfer
    $hashes = [regex]::Matches($transfer,'th_[1-9A-HJ-NP-Za-km-z]+')
    if ($hashes.Count -ne 2) { throw 'Missing recovered-wallet transfer hashes' }
    Save-PublicReceipt $hashes[0].Value 'approve'
    Save-PublicReceipt $hashes[1].Value 'meta'
    $balance = Read-Public "accounts/$recipient"
    $balance | Set-Content "$env:AE_RECEIPT_DIR/recipient-after.json"
    if (($balance | ConvertFrom-Json).balance -ne 2000000000000000) { throw 'Unexpected recipient balance' }
    Write-Output "Recovered wallet $owner delivered 0.001 test AE"
} finally {
    if (!$server.HasExited) { Stop-Process -Id $server.Id }
}

# Reproduce the LMS prototype on æternity testnet

For a first transfer using the checked-in build, start with the [Quickstart](../QUICKSTART.md). This guide covers rebuilding the contract, the original benchmark run, and wallet recovery.

Use a fresh Windows copy containing only the public sources and build artifacts. Do not copy or reset a live `.testwallet` directory. The prototype reserves LMS signing positions in SQLite before signing and encrypts secrets with Windows DPAPI. Never publish the wallet database, call the key helper directly in a logged shell, or reuse a wallet snapshot. Use testnet funds only.

The original run used Node 22, Python 3.11, Windows PowerShell 7, `pywin32`, `pyhsslms==2.0.0`, `@aeternity/aepp-sdk@15.0.1`, and `@aeternity/aepp-calldata@1.10.0`. OTP's `escript` must be on PATH to rebuild. The scripts expect the JavaScript packages in a sibling `rpt-arena` folder, and the Python LMS library in `tools-lib`. From the parent of a checkout named `ae-pq-ga`:

```powershell
python -m pip install pywin32
python -m pip install --target ae-pq-ga/tools-lib pyhsslms==2.0.0
npm.cmd install --prefix rpt-arena --save-exact @aeternity/aepp-sdk@15.0.1 @aeternity/aepp-calldata@1.10.0

$p = 'ae-pq-ga/prototype'
$cli = 'rpt-arena/node_modules/@aeternity/aepp-sdk/bin/aesophia_cli'
escript $cli "$p/LmsSpendGA.aes" -o "$p/LmsSpendGA.aeb"
escript $cli --no_code --create_json_aci "$p/LmsSpendGA.aes" -o "$p/LmsSpendGA.aci.json"
node "$p/live.cjs" init
```

Set `$relay` and `$recipient` to the disposable **public** relay and recipient addresses printed by `init`. Confirm the relay received faucet funds before broadcasting. Use a scratch copy because these commands write new receipts over the archived ones.

```powershell
$api = 'https://testnet.aeternity.io/v3'
Invoke-RestMethod -Method Post "https://faucet.aepps.com/account/$relay"
Invoke-RestMethod "$api/accounts/$relay"
& "$p/submit-testnet.ps1" -Steps fund,attach

$height = (Invoke-RestMethod "$api/status").top_block_height
node "$p/live.cjs" first $height
& "$p/submit-testnet.ps1" -Steps first-approve,first-meta
Invoke-RestMethod "$api/accounts/$recipient" | ConvertTo-Json | Set-Content -Encoding utf8NoBOM "$p/balance-first.json"

$height = (Invoke-RestMethod "$api/status").top_block_height
node "$p/live.cjs" rotate $height
node "$p/live.cjs" second $height
& "$p/submit-testnet.ps1" -Steps rotate,second-approve,second-meta
Invoke-RestMethod "$api/accounts/$recipient" | ConvertTo-Json | Set-Content -Encoding utf8NoBOM "$p/balance-second.json"

node "$p/check-live.cjs"
```

The builder assumes fresh accounts and uses fixed nonces, test amounts, and fees. Approvals expire 300 blocks after the supplied height. If submission is interrupted, first look up the printed transaction hash on the testnet; do not reset the signing state or generate a different message with a used LMS leaf. The final checker runs historical dry-runs and does not broadcast transactions. The checked-in receipts are from the original run; these instructions have not been independently rerun on a clean Windows machine for this publication.

## Use the testnet wallet

Use the same Windows user and machine, with `curl.exe` on PATH. Finish funding and attaching the test account first. To adopt an existing demo account, run `enroll` only against its latest, complete signing state. New LMS keys are enrolled when generated.

```powershell
$wallet = "$p/wallet.cjs"
node $wallet enroll
node $wallet status
node $wallet quote $recipient 0.0013
node $wallet prepare $recipient 0.0013
node $wallet resume
node $wallet archive
```

`quote` shows the upper fee bound in aettos (1 AE = 10^18 aettos); it is not the final charge. `prepare` saves signed transactions locally. To test interruption, use `approve-only` instead of the first `resume`, exit after approval is confirmed, and run `resume` again from a new process. It looks up the same saved transactions and does not sign again. If a saved transfer has expired and has not been mined, `retry-expired` prepares a replacement before you run `resume` again. That expiry path has not yet been exercised end to end on testnet. Archive a completed or expired operation before preparing one for a different recipient or amount.

### Rotate and recover

`status` warns when five signing positions remain. The last two are reserved for rotation. Use `node $wallet rotate` to prepare a rotation, then `resume`, `archive`, and `status` to confirm the new epoch and remaining positions.

```powershell
python "$p/testwallet.py" backup "$p/.testwallet/key-backup.db"
python "$p/testwallet.py" recover "$p/.testwallet/key-backup.db"
```

Recovery relies on the separate, up-to-date `.leaf-journal.db` and the same Windows user's DPAPI credentials. A stale key backup does not lower a signing index when the current journal is present. Recovery refuses an LMS key missing from the journal. Restoring both the key database and the journal to an older state is **not** safe; external rollback protection is not implemented. Run only one active wallet copy and make a new encrypted key backup after rotation. Never publish either database or the saved signed operations.

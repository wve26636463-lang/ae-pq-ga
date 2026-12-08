# Reproduce the LMS prototype on æternity testnet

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

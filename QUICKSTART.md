# Quickstart: your first testnet transfer

Run the Windows CLI from a fresh clone, create a disposable Generalized Account (GA), and send 0.001 testnet AE. This uses the checked-in contract build, so you do not need Erlang or a Sophia compiler. Installation, faucet availability, and block confirmations determine how long it takes.

**Testnet only.** Use one Windows machine and user. Do not use real funds, an existing wallet, or a restored copy of the signing state.

## 1. Clone and install

Use PowerShell 7 with Git, Node.js 22, Python 3.11 and `curl.exe` on PATH. Run the following from an empty folder. Stay in that folder for the remaining commands.

```powershell
git clone https://github.com/wve26636463-lang/ae-pq-ga.git
New-Item -ItemType Directory -Path rpt-arena | Out-Null
npm.cmd install --prefix rpt-arena --save-exact @aeternity/aepp-sdk@15.0.1 @aeternity/aepp-calldata@1.10.0
python -m pip install pywin32
python -m pip install --target ae-pq-ga/tools-lib pyhsslms==2.0.0

$p = 'ae-pq-ga/prototype'
$wallet = "$p/wallet.cjs"
$api = 'https://testnet.aeternity.io/v3'
node "$p/live.cjs" init
```

Stop if a command fails. `init` prints three **public** `ak_` addresses: `owner` (the future GA), `relay` (the fee payer), and `recipient`. It creates local signing state and prepares two transactions without broadcasting them. Run it only once for this fresh clone.

## 2. Fund the relay and attach the GA

Paste the three values printed by `init` into the variables below. The faucet funds the **relay**, not the owner or recipient.

```powershell
$relay = 'PASTE_RELAY_ADDRESS'
$owner = 'PASTE_OWNER_ADDRESS'
$recipient = 'PASTE_RECIPIENT_ADDRESS'
if ((Invoke-RestMethod "$api/status").network_id -ne 'ae_uat') { throw 'Wrong network' }
Invoke-RestMethod -Method Post "https://faucet.aepps.com/account/$relay"
```

Wait until `Invoke-RestMethod "$api/accounts/$relay"` shows a funded relay. The bootstrap sends 0.5 testnet AE from the relay to the owner, so the relay needs more than 0.5 AE to cover the funding transaction and later approval costs. If the faucet is down or the balance is insufficient, stop; do not substitute mainnet funds.

```powershell
& "$p/submit-testnet.ps1" -Steps fund,attach
(Invoke-RestMethod "$api/accounts/$owner").kind
```

Expected: both transactions are confirmed and the account kind is `generalized`.

## 3. Quote, sign once, and verify delivery

```powershell
node $wallet status
node $wallet quote $recipient 0.001
```

Check that the quote shows your recipient and `amountAettos: '1000000000000000'`. The maximum fee is also in aettos, not AE. If you accept the quote, run:

```powershell
node $wallet prepare $recipient 0.001
node $wallet resume
(Invoke-RestMethod "$api/accounts/$recipient").balance
```

Done when you see `Contract call confirmed` and `Transfer confirmed` with testnet transaction hashes, and the fresh recipient balance is `1000000000000000` aettos (0.001 AE). After verification, run `node $wallet archive`.

If interrupted after `prepare`, run `resume` with the **same** local state instead of preparing a new signature. If bootstrap submission is interrupted, check any printed transaction hash before retrying. Do not delete or restore `.testwallet` or `.leaf-journal.db` to retry.

For contract builds, key rotation, recovery limits, and the original two-transfer demo, see the [reproduction guide](prototype/REPRODUCE.md). The repository has [archived public testnet receipts](README.md#public-testnet-milestone); this abbreviated setup has not been independently rerun end to end on a clean Windows machine.

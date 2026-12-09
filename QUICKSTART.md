# Quickstart: run the current testnet trial

Use a fresh Windows checkout on a local NTFS drive. You need Git, PowerShell 7, Node 22, Python 3.11 and `curl.exe`. The checked-in Sophia build means you do not need Erlang for this trial.

```powershell
git clone https://github.com/wve26636463-lang/ae-pq-ga.git
Set-Location ae-pq-ga
npm.cmd ci
python -m pip install pywin32==306 cryptography==43.0.3
python -m pip install --target tools-lib pyhsslms==2.0.0
node prototype/check-wallet.cjs
node prototype/verify-v2.cjs
```

Stop if a command fails. These checks do not broadcast. To also try the live recovery and payment workflow, choose a fresh trial name and a free local port:

```powershell
& ./prototype/recovery-trial.ps1 -TrialName my-first-test -Port 18766
```

This creates disposable keys, requests faucet funds, and sends transactions on **ae_uat only**. It recovers the first key into an empty wallet, pays 0.001 AE, rotates normally and then through the emergency path, and makes a second payment. A successful run ends with a recipient balance of 0.002 testnet AE. Never point the exhaustion fixture at an existing wallet or witness. Do not share the generated signing state, databases or recovery files.

See the [evidence and test limits](prototype/V2-REPAIRS.md) and [manual wallet setup](prototype/REPRODUCE.md). If you need to reproduce the historical first-transfer demo rather than the current wallet, use its [pinned Quickstart](https://github.com/wve26636463-lang/ae-pq-ga/blob/695215436299e4a36cf003bdd75fd7ae48e9d581/QUICKSTART.md).

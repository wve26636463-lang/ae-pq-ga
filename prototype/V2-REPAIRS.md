# AE LMS GA v2: recovery and emergency rotation

This experimental wallet runs on the public æternity testnet (`ae_uat`). The GA contract is pure Sophia and uses LMS-SHA256 H5 with LM-OTS W2 for native AE transfers. The initial attachment still uses Ed25519. A payment uses a relay approval and a GA meta-transaction. Use a **new testnet GA and a new signing-index service** for v2; existing deployments keep their original policy. Do not use real funds.

## What was tested

The trial recovered the first-generation key into an empty wallet and paid 0.001 testnet AE. It rotated normally, simulated exhaustion of ordinary signing slots in the trial-only witness database, and then executed an emergency rotation on testnet. A second recovery and payment brought the same recipient to 0.002 AE.

| Operation | Rechecked height | Testnet fee (AE) |
| --- | ---: | ---: |
| Payment after first-generation recovery, including approval | 1,323,951 | 0.02095539 |
| Regular rotation | 1,323,951 | 0.01766475 |
| Emergency rotation after simulated exhaustion | 1,323,952 | 0.01920810 |
| Payment after recovery of the successor, including approval | 1,323,954 | 0.02077092 |

The [original receipts](v2-testnet-evidence.json) and [confirmation recheck](v2-confirmations.json) are separate. The same final-payment hash was first observed at height 1,323,953 and later at 1,323,954; the cause was not independently established. Earlier expiry and recovery runs are documented in the [v1 audit handoff](AUDIT-HANDOFF.md).

## What changed after the review

- **First-generation backup:** initialization verifies portable backup material against the attachment before signing. The submission script checks again before funding or attaching. Recovery verifies the live key and expected contract on-chain.
- **Signing-state rollback:** a separate witness stores the allocation high-water mark. A lagging witness causes signing to stop, and the witness fences off an old writer after promotion. The tests used separate directories on one computer.
- **Rotation and exhausted slots:** ordinary spending uses leaves 0–29 and routine rotation can use 0–30. Leaf 31 is reserved for a deterministic certificate that approves only one successor. Separate window proofs limit activation by block height. A deterministic successor is not a recovery path for a leaked parent seed: someone holding that seed can derive the successor.
- **Retry and archival:** the wallet checks signed intent before retrying, checks canonical inclusion and the inner spend result, and waits for two subsequent key blocks before archival. Enrollment and root-level allocation use separate credentials.

The emergency certificate and its activation proof are a new protocol and still need independent cryptographic review. The window schedule covers heights 0–16,777,215. A separate physical-device test for TLS, power loss, and independent witness storage is still outstanding. Joint rollback of the primary and witness can reuse a signing position. These are release limits, not production recommendations.

## Run from GitHub

Use a fresh Windows checkout on a local NTFS volume; run PowerShell 7 with Git, Node 22, Python 3.11 and `curl.exe` available. Run the following from the repository root. The checked-in build does not require Erlang.

```powershell
$p = 'prototype'
python -m pip install pywin32==306 cryptography==43.0.3
python -m pip install --target tools-lib pyhsslms==2.0.0
npm.cmd ci
node "$p/check-wallet.cjs"
python "$p/check-recovery.py"
node "$p/verify-v2.cjs"
```

The verifier checks the archived public transactions; add `--check-chain` to query the public testnet again without sending a transaction. To rebuild, use an OTP `escript` and the SDK's pinned Sophia CLI:

```powershell
$compiler = 'node_modules/@aeternity/aepp-sdk/bin/aesophia_cli'
escript $compiler "$p/LmsSpendGA2.aes" -o "$p/LmsSpendGA2.aeb"
escript $compiler --no_code --create_json_aci "$p/LmsSpendGA2.aes" -o "$p/LmsSpendGA2.aci.json"
node "$p/verify-v2.cjs"
```

For a **live testnet trial**, use a fresh name and an unused local port. This creates disposable test keys, requests faucet funds, and broadcasts on `ae_uat`. Never run the exhaustion fixture against an existing wallet or witness.

```powershell
& "$p/recovery-trial.ps1" -TrialName my-v2-check -Port 18766
```

The trial stores fresh receipts separately from the tracked evidence. A clean-Windows run by a new tester is not part of the published verification. The source and public evidence archive can be built with `python prototype/pack-audit.py ae-lms-ga-testnet.zip`. The archive includes its own SHA-256 manifest. See the [wallet and service commands](REPRODUCE.md) for manual operation.

# Operate the v2 testnet wallet

Start with the [v2 setup and disposable testnet trial](V2-REPAIRS.md). Use a fresh `ae_uat` GA. Do not point v2 at a v1 database or reuse live wallet material.

## Set up the signing-index service

Use a separate fault domain for the witness and preserve a single active writer. Set `AE_LEAF_WITNESS_DB` on the service host. Create the primary database and enrollment token only once:

```powershell
python "$p/leaf_authority.py" init $primaryDb $registrationTokenFile
python "$p/leaf_authority.py" serve $primaryDb $registrationTokenFile --bind $bindAddress --port 18764 --cert $certFile --key $keyFile
```

The remote listener requires TLS. The included recovery trial uses local loopback and isolated directories instead. Configure the wallet with `AE_LEAF_URL`, `AE_LEAF_AUTHORITY` (the identity printed by initialization), `AE_LEAF_TOKEN_FILE`, `AE_WALLET_DIR`, `AE_WALLET_BACKUP_DIR`, and `AE_WALLET_RECOVERY_KEY_FILE` (a separately stored file containing 32 random bytes). Set `AE_RECEIPT_DIR` to a separate output folder if running the submission script manually. Keep all local credentials, backups, databases, and unbroadcast signed operations private.

## Attach, pay, and recover

```powershell
node "$p/live.cjs" init
# Fund the printed relay with ae_uat faucet funds and confirm its balance.
& "$p/submit-testnet.ps1" -Steps fund,attach
$wallet = "$p/wallet.cjs"
node $wallet status
node $wallet quote $recipient 0.001
node $wallet prepare $recipient 0.001
# Review the updated amount and fee bound before broadcasting.
node $wallet resume
node $wallet archive
```

Use the public recipient address from initialization or another disposable testnet address. A quote is advisory: `prepare` rechecks pricing. Wait for two more key blocks before archival. If submission is interrupted, resume the saved operation; do not reset the wallet. For an expired transfer, use `retry-expired` and then `resume`.

Use `rotate` for routine rotation or `succession` for exhausted ordinary slots, then `resume`. Do not prepare emergency succession while a conflicting ordinary rotation can still take effect. Use `retry-rotation` to rebuild a saved rotation's relay transaction as applicable. Recovery uses a new empty wallet directory, the appropriate encrypted backup, its independent key, and access to the current signing-index service:

```powershell
node $wallet recover-portable $backupFile $gaAddress
```

The service's `promote` command appoints a new writer against the same trusted witness. Revocation of a root's ordinary allocation uses `revoke DATABASE TOKEN_FILE --public-id FINGERPRINT`; the fingerprint is SHA-256 of the LMS identifier followed by the root. A simultaneous rollback of primary and witness is not safe. Two-device verification and independent review of emergency rotation remain open.

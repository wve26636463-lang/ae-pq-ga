# AE Post-Quantum GA

A pure Sophia prototype for post-quantum authorization of native æternity transfers. It uses SHA-256 LMS/LM-OTS W2 ([RFC 8554](https://www.rfc-editor.org/rfc/rfc8554.html)) and runs on the existing ae_uat public testnet without adding any FATE instructions or upgrading nodes.

**Try it:** [Windows testnet Quickstart](QUICKSTART.md). To check the result without installing anything, start with the public testnet receipts below.

## Latest testnet snapshot: v2 recovery

The [v2 testnet snapshot](prototype/V2-REPAIRS.md) adds first-generation backup verification, an external signing-index witness, and emergency key rotation. Recovery from an empty wallet and payment under the successor key were tested on `ae_uat`. The two-device failure test and independent review of the new rotation protocol are still open. The current code and testnet tools are in `prototype/`; no sibling project is required. To run the original wallet, use the [historical Quickstart pinned to its commit](https://github.com/wve26636463-lang/ae-pq-ga/blob/695215436299e4a36cf003bdd75fd7ae48e9d581/QUICKSTART.md).

## Public testnet milestone

A new Generalized Account (GA) sent **0.001 AE**, rotated its LMS key, and sent **another 0.001 AE from the same address**. Both transfers were included at key-block height **1,323,544**. The recorded recipient balance rose from zero to **0.002 testnet AE**.

| Recorded result | Before rotation | After rotation |
| --- | ---: | ---: |
| Amount received | 0.001 AE | 0.001 AE |
| Recipient balance after transfer | 0.001 AE | 0.002 AE |
| LMS approval execution gas | 320,354 | 304,406 |
| GA authorization execution gas | 8,607 | 8,607 |
| Total approval + transfer fees | 0.03086883 AE | 0.03039039 AE |

Fees are for this test configuration and exclude the separate funding, attachment, and key-rotation transactions.

- GA: `ak_r4Ff2UzPr2qSnywTdyctf5Qdu6w7qHQbN71kLJfzeKSMFjsee`
- Recipient: `ak_2KrN14edqg3neYfpb9GqAr8GPXMQsykprV1ohhiVGAgLQM8g6w`
- Node records: [attach](https://testnet.aeternity.io/v3/transactions/th_2dQCEqdHKVtBGZFCQBTL21jYJ6joW1qoJo6ctSLzV8iaiD3uPr) · [first transfer](https://testnet.aeternity.io/v3/transactions/th_2LNhfRZ38hri3yuXtJNpKPopKifdRJGoBqjLcYKLHFCvmMTDyK) · [key rotation](https://testnet.aeternity.io/v3/transactions/th_2JRmv7DAupjoGLdEbcBF9KTcXzsDaEJtoD9SQr8mEDFjxxH3LU) · [second transfer](https://testnet.aeternity.io/v3/transactions/th_XQG1Jcn2a7YjKShZSP5TeAq9rQs2CKEuvwcBf4GUy5P1FSgyj)
- Archived evidence: [first transfer receipt](prototype/first-meta-receipt.json) · [second transfer receipt](prototype/second-meta-receipt.json) · [historical denial checks](prototype/live-checks.json)

## One LMS signature, two transactions

1. A relay submits the LMS signature to `approve_spend`. The contract verifies the signature and records approval for a specific transaction digest and expiry.
2. A `GAMetaTx` supplies the inner `SpendTx`. The GA contract checks that its digest and authorization state match the approval, then consumes it.

Key rotation is separately authorized by the current LMS key and clears pending approvals. The archived historical dry-runs check duplicate submission, consumed approvals, changed digests, expiry, pre-rotation signatures after rotation, and attempts to invoke authorization without a GA context.

## Command-line wallet

The Windows testnet CLI accepts a recipient and amount, quotes an upper fee bound before signing, and saves the signed operation locally. It can resume after the approval is mined without signing again. The key store tracks remaining LMS signing positions and reserves the last two for rotation. See the [wallet commands and recovery limits](prototype/REPRODUCE.md#use-the-testnet-wallet).

- A separate [fee trial](prototype/low-fee-meta-receipt.json) sent 0.001 AE for a combined **0.02041866 testnet AE**: 0.01096680 AE in transaction fees and 0.00945186 AE in execution gas. The [approval](prototype/low-fee-approve-receipt.json) and [recipient balance](prototype/balance-low-fee.json) are archived. This was about one-third cheaper than the original runs, not a fee floor or mainnet quote.
- The CLI run confirmed a [user-specified 0.0013 AE transfer](https://testnet.aeternity.io/v3/transactions/th_2L1oJ7YyQzVuF3r4zJCRdu6eqrjKRFfme6prHH9RysMzdtLbw7) after restarting between [approval](https://testnet.aeternity.io/v3/transactions/th_jAfw4cmHDFxzyh9G7eRyVzigW54XuKqY76PAXSs5sv6yMvPwJ) and transfer, and a [second key rotation](https://testnet.aeternity.io/v3/transactions/th_TQYaKhHoCtZbXRnmGRcbEwTofD5oeFEgxPoqCsuX1bjhdzy4q) at the same GA address. Retrying an expired transfer is implemented but has not been tested end to end on testnet.

## Code and reproduction

- [`LmsSpendGA.aes`](prototype/LmsSpendGA.aes): testnet two-transaction implementation.
- [English reproduction guide](prototype/REPRODUCE.md): Windows test wallet, build commands, and receipt-check workflow.
- [`LmsGA.aes`](prototype/LmsGA.aes): earlier verifier and dry-run benchmark retained for comparison. W1 and W2 used 794,909 and 295,560 gas respectively in the archived valid-signature dry runs. Those runs did not execute a full GA transfer.

## Scope and safety

This is a testnet prototype, not a production wallet or independent security audit. The initial attachment is approved by the original classical account key; the demonstrated protection covers native AE transfers after attachment. Under the Ceres rules in Core v7.3.0, a basic account that has already sent a transaction cannot convert in place through `GAAttachTx`. LMS is stateful: signing positions must never be reused, including after a failed broadcast or wallet rollback. Do not use this prototype with real funds.

References: [æternity GA documentation](https://docs.aeternity.com/developer-documentation/protocol/generalized_accounts/ga_explained) · [Core v7.3.0 attach check](https://github.com/aeternity/aeternity/blob/v7.3.0/apps/aega/src/aega_attach_tx.erl#L308-L314)

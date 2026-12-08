# AE Post-Quantum GA

Research on post-quantum signature verification for æternity Generalized Accounts (GA) in Sophia/FATE. The goal is to test whether a new GA can verify standardized post-quantum signatures within existing transaction limits, without changing the Proof-of-Work mainnet protocol.

**Repository status:** This repository currently contains documentation. The first implementation and its acceptance-test evidence are not yet included here. This is not a mainnet migration guide. Do not send real funds to experimental accounts.

## Why Generalized Accounts?

A GA keeps funds in the `ak_` account and delegates authorization to an attached contract. Sophia exposes transaction context through `Auth.tx_hash`; the verifier must still bind authorization to the intended account, network, and transaction and enforce replay protection. GA provides a place to change the authorization rules; it does not, by itself, make an account post-quantum secure.

Ethereum account-abstraction work is a useful design reference. Solidity or EVM implementations cannot be compiled directly to Sophia. Standards, test vectors, and authorization patterns are reusable. Consensus signatures are outside this project's scope.

## Candidate algorithms

| Candidate | Standard | Raw public key / signature | Validation focus |
| --- | --- | ---: | --- |
| ML-DSA-44 | [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) | 1,312 / 2,420 bytes | SHAKE and polynomial arithmetic in FATE; execution cost and encoded transaction size. |
| SLH-DSA-SHA2-128s | [NIST FIPS 205](https://csrc.nist.gov/pubs/fips/205/final) | 32 / 7,856 bytes | Repeated hashing, signature size, verification time, and gas. |

These sizes are before ABI encoding. Benchmark pure Sophia first. A native FATE implementation, if needed, would require protocol work.

## Acceptance evidence to document

- Pinned node, compiler, and SDK versions; standard test vectors and a reference verifier.
- Valid signatures accepted, invalid messages or keys rejected, and malformed encodings rejected. Record gas, transaction size, and runtime.
- Network and transaction identifiers for the GA attach and a successfully authorized test transfer. Document replay protection and what the test actually exercised.
- Key rotation and recovery behavior, where supported. An independently sufficient classical-signature fallback prevents a claim of post-quantum account protection.

## Existing account limitations

Under the Ceres rules in Core v7.3.0, `GAAttachTx` must be the first outgoing transaction from a basic account. A basic address that has already sent a transaction cannot convert in place through that route. An existing GA can rotate keys or switch verification methods only if its attached authorization logic safely supports it. When migrating to a new address, application-specific rights tied to the old address may not follow the funds.

References: [æternity GA documentation](https://docs.aeternity.com/developer-documentation/protocol/generalized_accounts/ga_explained) · [Core v7.3.0 attach check](https://github.com/aeternity/aeternity/blob/v7.3.0/apps/aega/src/aega_attach_tx.erl#L308-L314)

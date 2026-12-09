# Audit handoff: earlier wallet revision

This is the English shipping summary of the earlier v1 audit handoff. Its evidence predates the v2 remediation; do not use these notes as operating instructions for the v2 CLI. See [v2 changes and remaining acceptance tests](V2-REPAIRS.md).

The earlier implementation used LMS_SHA256_M32_H5 and LMOTS_SHA256_N32_W2 for native AE transfers on `ae_uat`. Its tested stack included Sophia 8.0.0, Node 22.12.0, Python 3.11.9, SDK 15.0.1 and aepp-calldata 1.10.0. In the signed domain, big-endian unsigned fields bind the purpose, network, 32-byte GA identifier, generation and sequence. Transfer approval additionally binds the 32-byte transaction authorization digest and 8-byte expiration; routine v1 rotation binds the 16-byte new identifier and 32-byte root. Signing positions are reserved before signing, independently of the on-chain sequence. These formats describe v1, not the v2 emergency certificate.

## Archived evidence

- [Expiry and retry](expiry-evidence.json): old approval mined at 1,323,744 and expired before it could fund a transfer. Replacement approval and payment mined at 1,323,749. Repeated resume returned the same receipt, with a recipient balance of 0.001 AE. The replacement cost 0.02028594 testnet AE; the expired approval cost another 0.01774191.
- [Recovery trial](recovery-evidence.json): recovery into an empty wallet after rotation retained the same GA and paid 0.001 testnet AE. The two payment legs cost 0.02042496 testnet AE.
- [Interrupted rotation](rotation-retry-evidence.json): after a simulated connection failure, resuming submitted the unchanged operation.
- [Allocator simulation](allocator-evidence.json): exercises concurrent allocation, abandoned reservations, unpublished signatures, wallet snapshot rollback and recovery while the external index stays current. These are local simulations, not two-device disaster recovery.

The v1 review highlighted failure modes around first attachment, rotation with few leaves remaining, allocator rollback and fencing, expiry and idempotence, credential scope, and restoring the correct active root. The v2 package contains changes addressing the findings and new testnet evidence; it is not independent sign-off on those changes. Private signing materials, databases, tokens and unpublished transactions are excluded.

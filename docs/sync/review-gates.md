# Sync review gates

- Format vectors, signatures, encryption, bounds and malformed inputs: `tools/unit/sync-crypto.test.mjs`.
- Sync, conflicts, deletion, rotation and providers: `sync-engine.test.mjs`, `sync-wiring.test.mjs`, and the provider and server tests in `tools/unit/`.
- Server request mutations: `sync-server-fuzz.test.mjs`.
- Seeded decoder mutations: `sync-fuzz.test.mjs` (commit, checkpoint, recovery envelope, blob, listing, pairing, callback and path).
- Standalone recovery, history, wrong keys and tampering: `sync-decrypt.test.mjs`.
- Custom static analysis: `tools/scripts/semgrep/neuron-sync.yml` and its fixture, run by the security workflow.

Still required before the Phase 1 gate: format freeze by the owner, independent review, macOS and Linux runs, and ASVS V2/V5/V11/V14 review. The custom Semgrep rules still need validation with Semgrep and a rule for sodium length checks. The decoder fuzz does not yet cover every envelope variant or prove absence of partial results. These checks do not substitute for those reviews.

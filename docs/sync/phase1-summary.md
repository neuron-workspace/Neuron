# Sync Phase 1 summary

**Scope:** the `origin/dev..HEAD` stack on `feat/sync-phase-1`, the draft [format v1](format-v1.md), and decisions D39–D45. Phase 1 is a local-folder sync implementation, still behind its experimental gate. The format is **draft**, pending the T-080d freeze.

## Built

| Area | Result |
| --- | --- |
| Crypto and format (A) | Pinned libsodium; per-device signing/box keys, per-epoch workspace keys, required recovery key and optional passphrase envelope; signed encrypted commits, padded encrypted blobs, checkpoints, strict decoders and frozen test vectors. Keyed FastCDC chunks files at 128 KiB–2 MiB; within an epoch, equal chunks derive the same blob key. |
| Folder engine (B1) | Write-once, hard-link-backed folder store; setup and recovery join; verified device registry, causal log replay, rollback/equivocation alarms, checkpoints, durable pending commits and crash adoption. Planner keeps both conflicting versions, validates portable paths and pauses large remote changes. |
| App wiring (B2) | Crypto and store run in an Electron utility process. Main owns keychain-wrapped keys, scheduling, guarded workspace I/O, required journal capture, trash deletes and the main-only sync settings key. `.neuron/sync-ignore` excludes paths in both directions. |
| Setup and status (C1) | Settings can set up, join, approve a mass change, sync now and turn off. Setup checks the recovery-key confirmation. Status shows pause/alarm reasons, exclusions and conflict copies; the status bar keeps a **Conflicts (N)** count while copies remain. Worker crash and Turn off/rejoin recovery are handled. |
| Devices (C2) | Folder-mailbox pairing compares a six-digit code after commit/reveal; it rejects self-pairing and tampering, expires unanswered requests after ten minutes, and signs the add. Removal requires the recovery key, publishes new-epoch envelopes and a signed remove/rotate, then replaces the sync process. A signed key check binds the new epoch key to the rotation; an unpublished removal key stays pending. |
| Build and CI support | The stack includes affected-integration selection for `tools/procs.mjs`, a gitleaks exemption limited to format vectors, and build-only dependency advisory fixes/exception updates. The latest tar override is `^8.0.4`. |

## Decisions and reasons

| Record | Decision and recorded reason or constraint |
| --- | --- |
| **D39** | Adopt the BYOI design and Q1–Q19 defaults, plus keyed chunking and selective sync: mandatory end-to-end encryption, keep-both conflicts, recovery key, no telemetry, phased delivery and gates. Providers must see ciphertext, not file names; independent review precedes default-on sync. |
| **D40** | Use pinned `libsodium-wrappers-sumo` for Phase 1 crypto (including Argon2id); reserve `@aws-sdk/client-s3` for Phase 2. This satisfies D8's dependency approval and avoids hand-rolled crypto; other adapters need separate decisions. |
| **D41** | Run sync crypto/store in a utility process; main alone writes the workspace and keeps state under user data. Renderer plugins are not sandboxed, so the renderer gets status rather than keys or workspace write authority. |
| **D42** | Require pre-image journal capture for unattended writes; on failure, preserve the original and create a conflict copy. Give sync its own journal budget and send deletes to trash so automation cannot silently lose the user's history. |
| **D43** | Module-review decisions: `[[/Name]]` addresses the workspace root (documented Neuron extension); accept the documented safe-fs rename/unlink/trash path window without a native dependency; except the build-only minimatch advisory until 2027-03-01; close plugin redirect responses; show saved credentials as “Configured” and only a successful call as “Connected”; use project-owned 2FA OAuth registrations; fix the save race/external-change bar before the template and missing-workspace UI items (folder cleanup waits for deletion); merge PR #94 only with CI and no unresolved critical/high findings. D43 records no separate rationale for several of these review choices. |
| **D44** | For `dev`, run typecheck, unit tests, build and affected integration specs on all platforms; shared/unmapped changes run all integration specs. Run the full e2e suite at `dev→test` and `test→main`, with fixes returning through `dev`. This replaces D38's full-suite-on-every-`dev`-merge rule. |
| **D45** | Confirm Phase 1 defaults: pause above 50 changed files, or at least 10 exceeding 20% (the floor avoids prompts for each edit in tiny workspaces); require hard links because otherwise a torn object can masquerade as a completed write; type the recovery key on removal to make the new recovery envelope; allow one sync folder per workspace per computer to avoid shared device logs/state; require the signed rotation key check to prevent a swapped envelope. Accept duplicate storage across epochs because IDs/keys change with the epoch. Keep sync development-only or behind `NEURON_EXPERIMENTAL_SYNC=1` until T-080d, and seek OSTIF review once Phase 1 is functionally complete. |

## Security protections and evidence

| Protection | What the sources show |
| --- | --- |
| Untrusted objects | Size, magic, version, canonical headers and strict schemas are checked; commits verify the Ed25519 signature before parsing/decryption. Envelope headers bind workspace, epoch and recipient; blobs authenticate and require a final stream tag. Discovery keys locate signers but do not authorize devices. |
| History and writes | Verified registry, sequence/parent/vector checks and re-reading known commits detect replay, rollback and equivocation; an alarm stops both sync directions. Missing blobs defer a whole commit. Objects publish once by fsynced temp file plus hard link; manifest mismatch stops before local or remote mutation. |
| Local data and secrets | Portable path rules reject traversal, reserved names and unsafe collisions. Main re-reads files before apply and uses its save queue, atomic writer, required journal capture and trash. Keys stay in main/keychain storage, not renderer or sync-state JSON; Settings-only IPC guards sensitive actions. The worker is replaced after a data pass or removal to reclaim WASM memory. |
| Verification | `npm run test:sync` covers format vectors, tamper/wrong-key/truncation/limits, seeded decoder mutation and chunker properties. The engine's 249 simulated-device tests cover 111 crash boundaries and 200 seeded convergence runs. Pairing and removal add self-pairing, rotation crash, raw-commit and swapped-envelope cases. The handoff reports Windows typecheck, `npm test`, build, 45/45 integration specs, clean gitleaks/Semgrep checks and a built-worker run as a real utility process; #98–#100 CI was green on Windows, macOS and Linux. These are reported results, not a new run for this document. |

## Limits and next work

- [S3 setup guide](s3-setup.md) covers bucket permissions and connection settings.
- Phase 1 is limited to a local folder and hard-link-capable file systems; FAT/exFAT and unsupported shares are refused. One computer cannot use two local folders for the same sync folder. A removed device retains data it already held; removal protects subsequent sync. Rotation does not deduplicate across epochs.
- The engine cannot detect rollback of its entire local state without an independent trust anchor. FastCDC can change more than four chunks for inserts near a cut. Transfers are sequential; 100 MiB/file and 20,000-path limits apply, with retained tombstones counting toward the latter. Packing, GC, rename tracking, a history browser and three-way merge remain later work.
- **T-080d:** freeze format v1 before user data is written; add the standalone decrypt script and Semgrep rules; complete applicable security tests, crash-kill and decoder fuzz targets, ASVS V2/V5/V11/V14 review, and Windows/macOS/Linux runs. The handoff says C1 onward had not run on Linux or macOS because OSV blocked those jobs. The experimental gate stays until these gates pass; independent review is still required before default-on sync.
- **Key work:** rotating the recovery key alone and a full re-key remain unbuilt. The current removal flow rotates the workspace epoch using the existing, typed recovery key; full re-key is the later option for re-encrypting older data.
- **Phases 2–5:** S3-compatible storage/network and credentials; Drive/OneDrive (then Dropbox) OAuth adapters; LAN-first peer-to-peer; and a self-hosted Neuron Server. D45 carries Phase 2 cost-aware polling and large-file worker-thread notes, and Phase 4's best-effort internet P2P/own-TURN note.

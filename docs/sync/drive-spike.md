# Google Drive two-device spike

1. Register one Google OAuth client with the `drive.file` scope and sign in on device A with a real account.
2. Create a sync workspace on A and confirm that its objects appear in the visible `Neuron Sync` folder.
3. Sign in on device B with the same client ID and account, then join that workspace.
4. Check whether B can list the folder and its objects, read the manifest, and exchange changes in both directions.
5. Record the account type, consent configuration, observed visibility, and any errors. Repeat with a freshly authorized account.

The `drive.file` scope may not expose files created on another device, even with the same client ID. A fake server cannot establish whether this works with a real account.

Drive does not provide an atomic create-if-absent operation for names. The oldest-copy check resolves duplicates visible at the time of the check, but a delayed concurrent upload can arrive after a writer has returned `created`. Do not rely on it for a guaranteed single winner without an additional coordination mechanism.

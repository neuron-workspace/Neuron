# Recover files without Neuron

Keep a copy of your sync folder and recovery key. On a computer with Node.js 22 or newer, obtain a copy of Neuron's source and install its dependencies with `npm ci`. The decryptor uses the pinned libsodium package and does not need Electron or Neuron's app state.

In a terminal at the source directory, set `NEURON_RECOVERY_KEY` to your recovery key in your shell's environment, then run:

```sh
node tools/scripts/neuron-decrypt.mjs --store /path/to/sync-folder --out /path/to/empty-output
```

Alternatively, use `--recovery-key -` and supply the key on standard input. Avoid putting the key in shell history or sharing it. Add `--history` to recover previous versions under `.neuron-history`. Deleted files appear only in history. Conflicting or unsafe names are recovered under safe names, reported in the summary.

The output directory must be new or empty. The tool checks signed commits and authenticates the recovered content before writing. If verification fails, retain the original folder and investigate the error; do not discard your backups.

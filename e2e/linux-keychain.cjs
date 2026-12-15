// Preloaded (`-r`) into the end-to-end app on the Linux runner, by e2e/fixtures.ts.
//
// Playwright's own preload appends `--password-store=basic`, and a later switch
// wins over the `gnome-libsecret` fixtures.ts passes, so the key tests skipped.
// This runs after that preload and before the app, restoring the keychain
// ci.yml starts. A real backend, no faked encryption; Linux CI only.
const path = require('node:path');
const { app } = require('electron');

app.commandLine.appendSwitch('password-store', 'gnome-libsecret');

// Leave process.argv as the app would see it without this file: drop `-r <this file>`.
const index = process.argv.findIndex((arg) => path.resolve(arg) === __filename);
if (index > 0 && (process.argv[index - 1] === '-r' || process.argv[index - 1] === '--require')) {
  process.argv.splice(index - 1, 2);
}

// node-pty's `spawn-helper` (macOS/Linux) is extracted by npm without its
// executable bit (0644), so every pty spawn fails with a bare "posix_spawnp
// failed". It also ships that way: electron-builder copies modes as they are on
// disk, so the packaged terminal could not start a shell. Found by the CI matrix
// (empty terminal pane on macOS, nothing reported).
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

if (process.platform !== 'win32') {
  const root = join('node_modules', 'node-pty');
  let fixed = 0;

  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.name !== 'spawn-helper') continue;
      try {
        const mode = statSync(full).mode;
        if ((mode & 0o111) !== 0) continue;
        chmodSync(full, 0o755);
        fixed += 1;
      } catch { /* nothing we can do; the pty error will say so */ }
    }
  };

  if (existsSync(root)) walk(root);
  if (fixed > 0) console.log(`fix-pty-permissions: made ${fixed} spawn-helper binar${fixed === 1 ? 'y' : 'ies'} executable`);
}

// Import first in any test that opens loopback TCP. Node 24.0-24.15 on Windows (libuv
// 1.51) can fast-fail (0xC0000409, no message) inside uv_tcp_connect: an uninitialised
// OSVERSIONINFOW handed to RtlGetVersion overruns the stack (nodejs/node#63620, libuv
// aabb7651, fixed in 24.16). No fake server can avoid it, so such a Node re-runs the
// test under Electron's own Node (fixed; the app ships it). Delete once Node >= 24.16.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [major, minor] = process.versions.node.split('.').map(Number);
if (process.platform === 'win32' && major === 24 && minor < 16 && !process.versions.electron) {
  let electron = null;
  try { electron = createRequire(import.meta.url)('electron'); } catch { /* not installed: run here */ }
  if (typeof electron === 'string') {
    const r = spawnSync(electron, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    process.exit(r.status ?? 1);
  }
}

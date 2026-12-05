import { spawnSync } from 'node:child_process';

const probe = spawnSync('semgrep', ['--version'], { shell: process.platform === 'win32', encoding: 'utf8' });
if (probe.error?.code === 'ENOENT' || probe.status === 1 && /not recognized|not found/i.test(probe.stderr)) {
  console.log('sync-semgrep: skipped (semgrep is not on PATH)');
} else {
  if (probe.status !== 0) throw new Error(`semgrep probe failed: ${probe.stderr}`);
  const result = spawnSync('semgrep', ['--test', 'tools/scripts/semgrep'], { shell: process.platform === 'win32', stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

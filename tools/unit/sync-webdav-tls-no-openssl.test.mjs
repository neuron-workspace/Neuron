import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('WebDAV TLS runs its pin and credential checks with an empty PATH', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  env.PATH = '';
  const suite = fileURLToPath(new URL('./sync-webdav-tls.test.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [suite], { env, encoding: 'utf8', windowsHide: true });
  // A successful exit alone also matched the old silent skip.
  const checks = /WebDAV TLS tests passed \((\d+) checks\)/.exec(output);
  assert.ok(checks && Number(checks[1]) >= 20, output);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish/tokens.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const file = path.join('tools', '.publish-tokens-test.cjs');
fs.writeFileSync(file, outputFiles[0].text);
const { PublishTokenStore } = createRequire(import.meta.url)('../.publish-tokens-test.cjs');
fs.rmSync(file);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-tokens-'));
const codec = { available: true, encrypt: value => Buffer.from(value.split('').reverse().join('')), decrypt: value => value.toString().split('').reverse().join('') };
try {
  const store = new PublishTokenStore(dir, codec);
  store.save('netlify', 'secret-token');
  store.save('vercel', 'other-token');
  assert.equal(store.get('netlify'), 'secret-token');
  assert.equal(store.get('vercel'), 'other-token');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'publish', 'tokens.json'), 'utf8'), /secret-token|other-token/);
  assert.throws(() => store.save('sync', 'secret'), /provider/);
  assert.throws(() => new PublishTokenStore(dir, { ...codec, available: false }).save('netlify', 'another'), /keychain/);
  assert.equal(store.get('netlify'), 'secret-token');
  store.clear('netlify');
  assert.equal(store.get('netlify'), null);
  assert.equal(store.get('vercel'), 'other-token');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

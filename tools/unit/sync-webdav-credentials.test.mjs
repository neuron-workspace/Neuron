import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadSync } from './sync-test-helpers.mjs';

const { parseWebDavTarget, parseWebDavCredentials, WebDavCredentialStore } = await loadSync('webdav-setup', ['webdav-setup']);
const target = parseWebDavTarget({ url: 'https://example.com/dav' });
assert.deepEqual(target, { url: 'https://example.com/dav/' });
for (const url of ['http://localhost/dav', 'http://127.0.0.2/dav', 'http://example.com/dav', 'https://user:pass@example.com/', 'https://example.com/?x=1', 'https://example.com/a%2fb']) {
  assert.throws(() => parseWebDavTarget({ url }));
}
assert.equal(parseWebDavTarget({ url: 'http://127.0.0.1:1234/dav' }).url, 'http://127.0.0.1:1234/dav/');
assert.throws(() => parseWebDavTarget({ url: target.url, extra: true }));
assert.throws(() => parseWebDavTarget({ url: target.url, spkiPin: 'bad' }));
assert.throws(() => parseWebDavCredentials({ username: 'a:b', password: 'p' }));
assert.throws(() => parseWebDavCredentials({ username: 'a', password: 'p\n' }));
const credentials = parseWebDavCredentials({ username: 'alice', password: 'secret' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-webdav-'));
const codec = { available: true, encrypt: s => Buffer.from(s.split('').reverse().join('')), decrypt: b => b.toString().split('').reverse().join('') };
try {
  const store = new WebDavCredentialStore(dir, codec);
  store.save('workspace', target, credentials);
  const raw = fs.readFileSync(path.join(dir, 'sync', 'credentials.json'), 'utf8');
  assert.ok(!raw.includes('alice') && !raw.includes('secret'));
  assert.deepEqual(store.get('workspace', target), credentials);
  assert.throws(() => store.get('workspace', { url: 'https://other.example/' }), /different server/);
  assert.throws(() => store.get('workspace', { ...target, spkiPin: 'A'.repeat(43) + '=' }), /different server/);
  assert.throws(() => new WebDavCredentialStore(dir, { ...codec, available: false }).get('workspace', target), /keychain/);
  store.clear('workspace');
  assert.equal(store.get('workspace', target), null);
  assert.throws(() => new WebDavCredentialStore(dir, { ...codec, available: false }).save('workspace', target, credentials), /keychain/);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('WebDAV setup validation and credentials passed');

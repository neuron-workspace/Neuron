// WebDAV over TLS against a self-signed loopback server: fingerprint discovery before setup,
// the confirmed SPKI pin as the only trust, and a changed key as a hard stop (nothing sent).
import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { build } from 'esbuild';
import { loadSync } from './sync-test-helpers.mjs';
import { startFakeWebDav } from './helpers/fake-webdav.mjs';

if (spawnSync('openssl', ['version'], { encoding: 'utf8' }).status !== 0) {
  console.log('skip WebDAV TLS tests (no openssl on PATH)');
  process.exit(0);
}
const s = await loadSync('webdav-tls', ['webdav-client', 'webdav-runner', 'webdav-setup', 'webdav-scheduler']);
const { outputFiles } = await build({ stdin: { contents: "export * from './src/main/journal'; export * from './src/main/save-file';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const journalModule = path.join(process.cwd(), 'tools', '.dav-tls-journal.cjs');
fs.writeFileSync(journalModule, outputFiles[0].text);
const { WriteJournal, createSaveQueue } = createRequire(import.meta.url)(journalModule);
fs.rmSync(journalModule);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-dav-tls-'));
// Windows builds of openssl look for a config at a build-time path; give it a minimal one.
const conf = path.join(temp, 'openssl.cnf');
fs.writeFileSync(conf, '[req]\ndistinguished_name = dn\n[dn]\n');
function selfSigned(name) {
  const cert = path.join(temp, `${name}.crt`), key = path.join(temp, `${name}.key`);
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { encoding: 'utf8', env: { ...process.env, OPENSSL_CONF: conf } });
  assert.equal(made.status, 0, made.stderr);
  const pem = fs.readFileSync(cert, 'utf8');
  return { tls: { cert: pem, key: fs.readFileSync(key, 'utf8') }, pem, pin: s.spkiPin(new X509Certificate(pem).raw) };
}
const first = selfSigned('first'), second = selfSigned('second');
assert.notEqual(first.pin, second.pin);
const fake = await startFakeWebDav(first.tls), rotated = await startFakeWebDav(second.tls);
const fast = { connectMs: 5_000 };
let checks = 0;
const isChanged = (error) => error instanceof s.WebDavCertificateChanged && error.hardStop === true && /certificate changed/.test(error.message);
try {
  assert.match(fake.url, /^https:\/\/127\.0\.0\.1:\d+\/dav\/$/);

  // First connect: the key to confirm, and not publicly trusted. Only a handshake: no request reached the server.
  assert.deepEqual(await s.discoverSpki(new URL(fake.url), fast), { pin: first.pin, trusted: false }); checks++;
  assert.equal(fake.requests.length, 0); checks++;
  await assert.rejects(s.discoverSpki(new URL('http://127.0.0.1:1/dav/')), /https/); checks++;

  // No pin: the system trust store decides, and refuses a self-signed server before any request.
  await assert.rejects(s.probeWebDav(new s.WebDavClient(fake.url, 'user', 'password', fast)), /does not trust/); checks++;
  assert.equal(fake.requests.length, 0, 'an untrusted server never sees the credentials'); checks++;

  // A mismatched pin: refused on the handshake with the hard-stop error, before any request.
  await assert.rejects(s.probeWebDav(new s.WebDavClient(fake.url, 'user', 'password', { ...fast, spkiPin: 'A'.repeat(43) + '=' })), isChanged); checks++;
  await assert.rejects(s.probeWebDav(new s.WebDavClient(rotated.url, 'user', 'password', { ...fast, spkiPin: first.pin })), isChanged); checks++;
  assert.equal(fake.requests.length + rotated.requests.length, 0, 'a changed key never sees the credentials'); checks++;

  // The confirmed pin: the whole probe runs over TLS with the credentials.
  await s.probeWebDav(new s.WebDavClient(fake.url, 'user', 'password', { ...fast, spkiPin: first.pin })); checks++;
  assert.ok(fake.requests.length > 0 && fake.requests.every(r => r.headers.authorization === `Basic ${Buffer.from('user:password').toString('base64')}`)); checks++;

  // A pin is refused with plain http (it would never be checked).
  assert.throws(() => new s.WebDavClient('http://127.0.0.1:1/dav/', 'u', 'p', { spkiPin: first.pin }), /HTTPS/); checks++;
  assert.throws(() => s.parseWebDavTarget({ url: 'http://127.0.0.1:1/dav/', spkiPin: first.pin }), /HTTPS/); checks++;

  // The runner (production client, no transport override) enforces the saved pin on every pass.
  const codec = { available: true, encrypt: v => Buffer.from(v), decrypt: b => b.toString() };
  const userData = path.join(temp, 'user'), root = path.join(temp, 'workspace'); fs.mkdirSync(root);
  const key = process.platform === 'win32' ? fs.realpathSync(root).toLowerCase() : fs.realpathSync(root);
  const store = new s.WebDavCredentialStore(userData, codec);
  const deps = { root, userData, codec, label: 'device', journal: new WriteJournal(userData), queue: createSaveQueue(), trash: async () => {} };
  const good = s.parseWebDavTarget({ url: fake.url, spkiPin: first.pin });
  store.save(key, good, { username: 'user', password: 'password' });
  fs.writeFileSync(path.join(root, 'note.md'), 'over tls');
  await new s.WebDavRunner({ ...deps, target: good }).run();
  assert.equal((await new s.WebDavClient(fake.url, 'user', 'password', { spkiPin: first.pin }).get('note.md', 100)).bytes.toString(), 'over tls'); checks++;
  assert.ok(!fs.readFileSync(path.join(userData, 'sync', 'credentials.json'), 'utf8').includes(first.pin), 'the pin is stored keychain-encrypted'); checks++;

  // The same saved pin against a server whose key changed: a hard stop, and the scheduler stays stopped.
  const moved = s.parseWebDavTarget({ url: rotated.url, spkiPin: first.pin });
  store.save(key, moved, { username: 'user', password: 'password' });
  s.forgetWebDavState(userData, root);
  const runner = new s.WebDavRunner({ ...deps, target: moved });
  await assert.rejects(runner.run(), isChanged); checks++;
  const pending = new Set();
  const timers = { setTimeout: (fn) => { const id = {}; pending.add(id); return id; }, clearTimeout: (id) => pending.delete(id) };
  let runs = 0;
  const scheduler = new s.WebDavScheduler({ timers, run: () => { runs++; return runner.run(); }, list: async () => [], onStatus: () => {} });
  const status = await scheduler.pass();
  assert.equal(status.state, 'alarm'); assert.match(status.reason, /certificate changed/); checks++;
  assert.equal(pending.size, 0, 'no retry is scheduled'); checks++;
  scheduler.focus(); scheduler.touch(); await scheduler.pass();
  assert.equal(runs, 1, 'focus, edits and Sync now do not reconnect'); checks++;
  assert.equal(rotated.requests.length, 0); checks++;
  // Settings with a pin the keychain does not hold are refused before any network.
  await assert.rejects(new s.WebDavRunner({ ...deps, target: { url: rotated.url, spkiPin: second.pin } }).run(), /different server/); checks++;

  // A publicly trusted certificate (here: added to the default CAs) needs no pin.
  if (typeof tls.setDefaultCACertificates === 'function') {
    const original = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...original, first.pem]);
    try {
      assert.deepEqual(await s.discoverSpki(new URL(fake.url), fast), { pin: first.pin, trusted: true }); checks++;
      await s.probeWebDav(new s.WebDavClient(fake.url, 'user', 'password', fast)); checks++;
      // Trusted for its own name only: the rotated server's different, untrusted certificate is still refused.
      assert.equal((await s.discoverSpki(new URL(rotated.url), fast)).trusted, false); checks++;
    } finally { tls.setDefaultCACertificates(original); }
  } else console.log('  skip trusted-CA case (Node without tls.setDefaultCACertificates)');
} finally {
  await fake.close(); await rotated.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`WebDAV TLS tests passed (${checks} checks)`);

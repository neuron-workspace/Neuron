// Sync Phase 2 (S2a): the S3 ObjectStore and the sync-network rules, against an
// in-process fake S3 server. The engine and wiring scenarios themselves run
// against S3 through `sync-engine.test.mjs --store=s3` and
// `sync-wiring.test.mjs --store=s3`; this file covers what only S3 has:
// conditional writes, paging, faults and retries, append-only keys, TLS/DNS rules
// and the SDK never reading credentials or settings from this computer.
// Run: node tools/unit/sync-s3.test.mjs
import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import * as tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { build } from 'esbuild';
import { loadSync, removeSyncScratch, root } from './sync-test-helpers.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';

const s = { ...(await loadSync('sync-s3')) };
// Every store is destroyed at the end so no keep-alive socket outlives the fake server.
const stores = [];
const createS3Store = s.createS3Store;
s.createS3Store = (...args) => { const made = createS3Store(...args); stores.push(made); return made; };
const enc = new TextEncoder();
const text = (b) => b === null ? null : new TextDecoder().decode(b);
const scratchPrefix = '.sync-s3-';
const tmp = fs.mkdtempSync(path.join(root, 'tools', scratchPrefix));
const fake = await startFakeS3();
let passed = 0, nextBucket = 0;
async function test(name, fn) {
  fake.reset();
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}`); throw error; }
}
const fast = { retry: { backoffMs: 1, attemptMs: 2_000 } };
function bucket(extra = {}) {
  const dir = path.join(tmp, `b${++nextBucket}`);
  return { dir, config: { ...fake.bucket(`bucket-${nextBucket}`, dir), ...extra } };
}
function store(options = fast, extra = {}) {
  const b = bucket(extra);
  return { ...b, store: s.createS3Store(b.config, fake.credentials, options) };
}
const mailbox = (c) => `mailbox/${c.repeat(32)}.m`;
const isTransport = (e) => !(e instanceof s.SyncError) && !(e instanceof s.SyncFormatError) && /could not be reached/.test(e.message);

// --- a minimal engine fixture (the full scenario set runs via sync-engine --store=s3) ---
class Workspace {
  files = new Map(); mtimes = new Map(); tick = 1;
  edit(p, v) { this.files.set(p, enc.encode(v)); this.mtimes.set(p, ++this.tick); }
  async list() { return [...this.files].map(([p, b]) => ({ path: p, size: b.length, mtimeMs: this.mtimes.get(p) ?? 0 })); }
  async read(p) { return this.files.get(p)?.slice() ?? null; }
  async write(p, b) { this.files.set(p, b.slice()); this.mtimes.set(p, ++this.tick); return { path: p, conflict: false }; }
  async remove(p) { this.files.delete(p); return { success: true }; }
  contents() { return Object.fromEntries([...this.files].sort(([a], [b]) => a < b ? -1 : 1).map(([p, b]) => [p, text(b)])); }
}
async function engines(n = 2) {
  const { dir, store: st } = store();
  await s.probeS3Store(st);
  const recoveryKey = s.generateRecoveryKey(), devices = [];
  for (let i = 0; i < n; i++) {
    const device = s.generateDeviceKeys(), workspace = new Workspace();
    const credentials = i === 0 ? await s.createRemote(st, device, recoveryKey, `Device ${i}`) : await s.joinWithRecoveryKey(st, device, recoveryKey, `Device ${i}`);
    const options = { ...credentials, store: st, device, workspace, state: new s.StateStore(path.join(dir, '..', `state-${nextBucket}-${i}`)), now: () => Date.UTC(2026, 11, 5) };
    devices.push({ device, workspace, options, engine: new s.SyncEngine(options) });
  }
  return { dir, store: st, recoveryKey, devices };
}
async function synced(d) { const r = await d.engine.syncOnce(); assert.equal(r.status, 'synced', JSON.stringify(r)); return r; }
/** Every commit in the store names only blobs that are there: nothing was half-published. */
async function noDanglingCommits(f) {
  const view = await s.verifyRemote(f.store, f.devices[0].options);
  for (const log of view.logs) for (const change of log.commit.body.changes) for (const chunk of change.content?.chunks ?? []) {
    assert.ok(await f.store.get(s.blobName(chunk.blobId), s.BLOB_MAX_BYTES), 'a published commit references a missing blob');
  }
}

try {
  await test('put-once, get, paged list with start-after, and only protocol names', async () => {
    const { dir, store: st } = store();
    assert.equal(await st.putOnce('neuron-sync.json', enc.encode('one')), 'created');
    assert.equal(await st.putOnce('neuron-sync.json', enc.encode('two')), 'exists');
    assert.equal(text(await st.get('neuron-sync.json', 3)), 'one');
    assert.ok(Buffer.isBuffer(await st.get('neuron-sync.json', 3)), 'a Buffer, like the folder store');
    assert.equal(await st.get(mailbox('9'), 10), null);
    for (const c of ['5', '1', '3', '2', '4']) await st.putOnce(mailbox(c), enc.encode(c));
    fs.writeFileSync(path.join(dir, 'desktop.ini'), 'clutter');
    fs.mkdirSync(path.join(dir, 'mailbox', 'nested'), { recursive: true }); fs.writeFileSync(path.join(dir, 'mailbox', 'nested', 'x.m'), 'clutter');
    const lists = fake.log.length;
    assert.deepEqual(await st.list('mailbox/'), ['1', '2', '3', '4', '5'].map(mailbox));
    assert.ok(fake.log.slice(lists).filter((l) => l.method === 'GET').length >= 3, 'continuation tokens followed (two keys per page)');
    assert.deepEqual(await st.list('mailbox/', mailbox('2')), ['3', '4', '5'].map(mailbox));
    assert.deepEqual(await st.list(''), [...['1', '2', '3', '4', '5'].map(mailbox), 'neuron-sync.json']);
    await assert.rejects(st.get('neuron-sync.json', 2), (e) => e.code === 'size');
    await assert.rejects(st.putOnce('../x', enc.encode('x')), /Invalid/);
    await assert.rejects(st.list('nope/'), /Invalid/);
    await assert.rejects(st.remove('neuron-sync.json'), /Only mailbox/);
    for (const l of fake.log) for (const h of Object.keys(l.headers)) assert.ok(!/checksum|content-md5/.test(h), `no checksum header unless required: ${h}`);
  });

  await test('a key prefix keeps the store inside one folder of the bucket', async () => {
    const { dir, store: st } = store(fast, { prefix: 'team/neuron/' });
    await st.putOnce('neuron-sync.json', enc.encode('in prefix'));
    assert.ok(fs.existsSync(path.join(dir, 'team', 'neuron', 'neuron-sync.json')));
    fs.writeFileSync(path.join(dir, 'neuron-sync.json'), 'outside the prefix');
    assert.deepEqual(await st.list(''), ['neuron-sync.json']);
    assert.equal(text(await st.get('neuron-sync.json', 100)), 'in prefix');
    for (const prefix of ['/abs/', 'a/../b/', 'no-slash', 'a//b/']) assert.throws(() => store(fast, { prefix }), /prefix/);
  });

  await test('transient faults are retried with backoff; persistent ones fail as transport errors, never as tampering', async () => {
    const { store: st } = store();
    fake.fault('status500', 2, { method: 'PUT' }); fake.fault('slowDown', 1, { method: 'PUT' });
    assert.equal(await st.putOnce('neuron-sync.json', enc.encode('after retries')), 'created');
    fake.fault('truncate', 2, { method: 'GET' });
    assert.equal(text(await st.get('neuron-sync.json', 100)), 'after retries', 'a truncated body is retried, never returned');
    fake.fault('truncate', 10, { method: 'GET' });
    await assert.rejects(st.get('neuron-sync.json', 100), isTransport);
    fake.reset();
    fake.fault('status500', 10);
    await assert.rejects(st.list(''), isTransport, 'never a partial listing');
    await assert.rejects(st.putOnce(mailbox('a'), enc.encode('x')), isTransport);
    fake.reset();
    const slow = s.createS3Store(bucket().config, fake.credentials, { retry: { backoffMs: 1, attemptMs: 300 } });
    fake.fault('timeout', 1);
    const started = Date.now();
    assert.deepEqual(await slow.list(''), [], 'a request that never answers hits its deadline and is retried');
    assert.ok(Date.now() - started < 5_000);
  });

  await test('a PUT that was stored but whose answer was lost is ours, not someone else\'s', async () => {
    const { store: st } = store();
    fake.fault('dropResponse', 1, { method: 'PUT' });
    assert.equal(await st.putOnce(mailbox('b'), enc.encode('mine')), 'created', 'the retry sees 412, reads our own bytes back');
    await st.putOnce(mailbox('c'), enc.encode('theirs'));
    // An ambiguous attempt (5xx), then 412 for an object with other bytes: still 'exists'.
    fake.fault('status500', 1, { method: 'PUT' });
    assert.equal(await st.putOnce(mailbox('c'), enc.encode('mine')), 'exists');
    assert.equal(text(await st.get(mailbox('c'), 10)), 'theirs');
    // A 412 on the first attempt is 'exists' without reading anything back.
    fake.log.length = 0;
    assert.equal(await st.putOnce(mailbox('c'), enc.encode('theirs')), 'exists');
    assert.deepEqual(fake.log.map((l) => l.method), ['PUT']);
  });

  await test('append-only key: deletes are refused quietly and nothing else changes', async () => {
    const { dir, store: st } = store();
    fake.flags.denyDelete = true;
    await st.putOnce(mailbox('d'), enc.encode('stays'));
    await st.remove(mailbox('d'));
    assert.ok(fs.existsSync(path.join(dir, 'mailbox', `${'d'.repeat(32)}.m`)));
    await s.probeS3Store(st);
    assert.deepEqual(await st.list(''), [mailbox('d')], 'the probe object it could not remove is not a protocol name');
  });

  await test('setup probe refuses a store that ignores If-None-Match', async () => {
    const { dir, store: st } = store();
    await s.probeS3Store(st);
    assert.deepEqual(fs.readdirSync(dir), [], 'the probe cleans up');
    fake.flags.ignoreIfNoneMatch = true;
    await assert.rejects(s.probeS3Store(st), (e) => e.code === 'no-conditional-writes' && /conditional writes/.test(e.message));
  });

  await test('network: TLS only, except loopback; the host is resolved once and pinned', async () => {
    let lookups = 0;
    const to = (address) => async () => { lookups++; return [{ address, family: 4 }]; };
    const port = new URL(fake.endpoint).port;
    const remote = { ...bucket().config, endpoint: `http://s3.example.test:${port}` };
    await assert.rejects(s.createS3Store(remote, fake.credentials, { ...fast, resolve: to('203.0.113.7') }).list(''), (e) => e.message === s.HTTPS_ONLY);
    // Node never calls `lookup` for an IP literal: refused when the store is made.
    for (const ip of ['10.0.0.5', '[fd00::1]', '[::ffff:10.0.0.5]']) assert.throws(() => s.createS3Store({ ...remote, endpoint: `http://${ip}:${port}` }, fake.credentials, fast), (e) => e.message === s.HTTPS_ONLY, ip);
    assert.equal(fake.log.length, 0, 'nothing was sent');
    lookups = 0;
    const local = s.createS3Store({ ...remote, endpoint: `http://store.localhost:${port}` }, fake.credentials, { ...fast, resolve: to('127.0.0.1') });
    for (let i = 0; i < 3; i++) await local.list('');
    fake.fault('status500', 1); await local.list('');
    assert.equal(lookups, 1, 'one DNS answer for the whole session');
    for (const [ip, loop] of [['127.0.0.1', true], ['127.9.9.9', true], ['::1', true], ['::ffff:127.0.0.1', true], ['10.0.0.1', false], ['::2', false], ['localhost', false], ['fe80::1', false]]) assert.equal(s.isLoopbackAddress(ip), loop, ip);
    for (const bad of ['ftp://x', 'https://user:pw@x', 'https://x/path', 'https://x/?q=1', 'not a url']) assert.throws(() => s.parseEndpoint(bad), (e) => e instanceof s.SyncError, bad);
    assert.equal(s.parseEndpoint('https://abc.r2.cloudflarestorage.com').origin, 'https://abc.r2.cloudflarestorage.com');
  });

  await test('SPKI pin: matches only the pinned key, and a malformed pin is refused', () => {
    const [a, b] = tls.rootCertificates.slice(0, 2).map((pem) => ({ raw: new X509Certificate(pem).raw }));
    const pin = s.spkiPin(a);
    assert.match(pin, /^[A-Za-z0-9+/]{43}=$/);
    assert.equal(s.checkSpkiPin(a, pin), undefined);
    assert.match(s.checkSpkiPin(b, pin).message, /pinned key/);
    assert.throws(() => store({ ...fast, spkiPin: 'not-a-pin' }), /pin/);
  });

  await test('S3 trusts its confirmed certificate and refuses a different one before sending a request', async () => {
    const { localhost, rotated } = JSON.parse(fs.readFileSync(new URL('./fixtures/webdav-tls.json', import.meta.url), 'utf8'));
    const server = await startFakeS3({ tls: localhost });
    try {
      const config = server.bucket('tls-bucket', path.join(tmp, 'tls'));
      const options = { retry: { ...fast.retry, attempts: 1 } };
      const untrusted = { ...config, spkiPin: s.spkiPin(Buffer.from(rotated.cert)), certificatePem: rotated.cert };
      await assert.rejects(s.createS3Store(untrusted, server.credentials, options).list(''), isTransport);
      assert.equal(server.log.length, 0, 'the server saw no signed request');
      const spkiPin = s.spkiPin(Buffer.from(localhost.cert));
      const certificatePem = await s.confirmServerCertificate(new URL(config.endpoint), spkiPin);
      const confirmed = s.createS3Store({ ...config, spkiPin, certificatePem }, server.credentials, options);
      assert.deepEqual(await confirmed.list(''), []);
      assert.equal(server.log.length, 1);
    } finally { await server.close(); }
  });

  await test('credentials: explicit static keys only; nothing from env, ~/.aws or the default chain', async () => {
    const home = path.join(tmp, 'home'); fs.mkdirSync(path.join(home, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), '[default]\naws_access_key_id = AKIAFROMFILE\naws_secret_access_key = fromfile\n');
    fs.writeFileSync(path.join(home, '.aws', 'config'), '[default]\nregion = eu-west-9\nendpoint_url = http://10.9.9.9\nrequest_checksum_calculation = when_supported\nmax_attempts = 9\n');
    const poison = {
      AWS_ACCESS_KEY_ID: 'AKIAFROMENV', AWS_SECRET_ACCESS_KEY: 'fromenv', AWS_SESSION_TOKEN: 'tok', AWS_REGION: 'eu-west-9', AWS_DEFAULT_REGION: 'eu-west-9',
      AWS_ENDPOINT_URL: 'http://10.9.9.9', AWS_ENDPOINT_URL_S3: 'http://10.9.9.9', AWS_PROFILE: 'default', AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_SUPPORTED',
      AWS_MAX_ATTEMPTS: '9', AWS_CONFIG_FILE: path.join(home, '.aws', 'config'), AWS_SHARED_CREDENTIALS_FILE: path.join(home, '.aws', 'credentials'), HOME: home, USERPROFILE: home,
    };
    const saved = Object.fromEntries(Object.keys(poison).map((k) => [k, process.env[k]]));
    Object.assign(process.env, poison);
    try {
      const { config } = bucket();
      for (const creds of [undefined, null, {}, { accessKeyId: '', secretAccessKey: 'x' }, { accessKeyId: 'AKIA', secretAccessKey: '' }, { accessKeyId: 'AKIA X', secretAccessKey: 'y' }]) {
        assert.throws(() => s.createS3Store(config, creds), (e) => e.code === 'state' && /never falls back/.test(e.message));
      }
      assert.throws(() => s.createS3Store({ ...config, region: '' }, fake.credentials), /region/);
      assert.throws(() => s.createS3Store({ ...config, endpoint: '' }, fake.credentials), /endpoint/);
      const st = s.createS3Store(config, fake.credentials, fast);
      fake.fault('status500', 1);
      await st.putOnce(mailbox('e'), enc.encode('explicit'));
      const puts = fake.log.filter((l) => l.method === 'PUT');
      assert.equal(puts.length, 2, 'our retry count, not AWS_MAX_ATTEMPTS');
      for (const l of puts) {
        assert.match(l.headers.authorization, new RegExp(`Credential=${fake.credentials.accessKeyId}/\\d{8}/us-east-1/s3/aws4_request`), 'explicit key and region');
        assert.equal(l.headers['x-amz-security-token'], undefined, 'no session token from the environment');
        assert.ok(!Object.keys(l.headers).some((h) => /checksum/.test(h)), 'checksums only when required');
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  await test('engine over S3: network faults pause with a reason and never half-commit; a retry completes', async () => {
    const f = await engines(2), [a, b] = f.devices;
    a.workspace.edit('note.md', 'base'); await synced(a); await synced(b);
    // Every commit upload fails: the pass pauses (not an alarm), blobs may be there, no commit is.
    a.workspace.edit('note.md', 'edited'); a.workspace.edit('new.md', 'new');
    fake.fault('status500', 1000, { method: 'PUT', key: 'log/' });
    const paused = await a.engine.syncOnce();
    assert.equal(paused.status, 'paused', JSON.stringify(paused)); assert.match(paused.reason, /could not be reached/);
    await noDanglingCommits(f);
    fake.reset();
    await synced(a); await synced(b);
    assert.deepEqual(b.workspace.contents(), a.workspace.contents());
    await noDanglingCommits(f);
    // A commit stored but its answer lost: adopted, no alarm.
    a.workspace.edit('note.md', 'lost answer');
    fake.fault('dropResponse', 1, { method: 'PUT', key: 'log/' });
    await synced(a); await synced(b);
    assert.equal(b.workspace.contents()['note.md'], 'lost answer');
    // Downloads cut short, then the listing unreachable: paused, local files untouched.
    a.workspace.edit('note.md', 'download me'); await synced(a);
    const before = b.workspace.contents();
    fake.fault('truncate', 1000, { method: 'GET', key: 'blobs/' });
    const cut = await b.engine.syncOnce();
    assert.equal(cut.status, 'paused', JSON.stringify(cut)); assert.deepEqual(b.workspace.contents(), before);
    fake.reset(); fake.fault('status500', 1000, { method: 'GET', key: '' });
    assert.equal((await b.engine.syncOnce()).status, 'paused');
    fake.reset();
    // Transient SlowDown is absorbed by retries.
    fake.fault('slowDown', 2);
    await synced(b);
    assert.equal(b.workspace.contents()['note.md'], 'download me');
    await noDanglingCommits(f);
  });

  await test('engine over S3 with an append-only key: sync and pairing work; only mailbox cleanup is skipped', async () => {
    fake.flags.denyDelete = true;
    const f = await engines(1), [a] = f.devices;
    a.workspace.edit('note.md', 'append only'); await synced(a);
    const fresh = s.generateDeviceKeys(), hex = (n) => s.toHex(s.sodium().randombytes_buf(n));
    const sid = hex(16), nNew = hex(32), nOld = hex(32);
    await s.newDeviceHello(f.store, fresh, 'Tablet', sid, nNew);
    assert.deepEqual((await s.pairRequests(f.store)).map((r) => r.label), ['Tablet']);
    await s.existingDeviceAccept(f.store, a.device, sid, nOld);
    const onNew = await s.newDeviceStep(f.store, fresh, sid, nNew, false);
    const onOld = await s.existingDeviceStep(f.store, a.device, sid, nOld);
    assert.equal(onNew.code, onOld.code);
    await s.existingDeviceApprove(f.store, a.device, a.options, sid, nOld, (op) => a.engine.publishDeviceOps([op]));
    const added = await s.newDeviceStep(f.store, fresh, sid, nNew, true);
    assert.equal(added.state, 'added');
    assert.equal((await f.store.list('mailbox/')).length, 4, 'hello, nonce, reveal and done stay behind');
    assert.deepEqual(await s.pairRequests(f.store), [], 'a finished session is not offered again');
    const keys = new Map(added.keys.map(([e, k]) => [e, s.fromHex(k, 32)]));
    const t = { device: fresh, workspace: new Workspace() };
    t.options = { workspaceId: added.workspaceId, keys, store: f.store, device: fresh, workspace: t.workspace, state: new s.StateStore(path.join(tmp, 'append-tablet')) };
    t.engine = new s.SyncEngine(t.options);
    await synced(t);
    assert.equal(t.workspace.contents()['note.md'], 'append only');
    t.workspace.edit('from-tablet.md', 'hi'); await synced(t); await synced(a);
    assert.equal(a.workspace.contents()['from-tablet.md'], 'hi');
  });

  await test('D40: encrypted S3 stays in the worker and publishing loads its own SDK on demand', async () => {
    const main = 'src/main/main.ts';
    const worker = 'src/main/sync/worker.ts';
    const syncStore = 'src/main/sync/s3-store.ts';
    const publishAdapter = 'src/main/ipc/publish/s3-target.ts';
    const { metafile } = await build({ absWorkingDir: root, entryPoints: [main, worker], bundle: true,
      outdir: 'out', write: false, metafile: true, platform: 'node', packages: 'external' });
    const sourcesFor = (entry) => Object.keys(Object.values(metafile.outputs).find((f) => f.entryPoint === entry).inputs);
    assert.ok(sourcesFor(worker).includes(syncStore));
    assert.ok(!sourcesFor(main).includes(syncStore), 'the main process must not load the encrypted store');
    assert.ok(!sourcesFor(worker).includes(publishAdapter), 'the sync worker must not load publishing');
    const sdkImports = Object.entries(metafile.inputs).flatMap(([file, input]) => input.imports
      .filter((entry) => entry.path.startsWith('@aws-sdk/')).map((entry) => [file, entry.path, entry.kind]));
    assert.deepEqual(sdkImports.sort(), [
      [publishAdapter, '@aws-sdk/client-s3', 'dynamic-import'],
      [syncStore, '@aws-sdk/client-s3', 'import-statement'],
    ]);
  });

  console.log(`sync-s3: ${passed} checks passed`);
} finally {
  for (const made of stores) made.destroy();
  await fake.close();
  await removeSyncScratch(tmp, scratchPrefix);
}

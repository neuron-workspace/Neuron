// Sync Phase 2 (S2b): S3 setup from main. The location check, the keychain-wrapped
// access key (write-only, bound to its store), the D45 polling schedule on a fake
// clock, and the V12/V13 gate: a planted secret never shows up in anything the
// sync process sends back, any status, its output, the files main writes or the
// requests the store receives. Main hands the key to the worker in memory only.
// Run: node tools/unit/sync-s3-setup.test.mjs
import './helpers/fixed-node.mjs';
import { build } from 'esbuild';
import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { root } from './sync-test-helpers.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';

const scratch = fs.mkdtempSync(join(root, 'tools', '.sync-s3-setup-'));
const bundle = async (contents, file) => {
  const out = join(scratch, file);
  await build({ stdin: { contents, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent' });
  return out;
};
const workerFile = await bundle(`import './src/main/sync/worker';`, 'worker.cjs');
const m = createRequire(import.meta.url)(await bundle(
  ['sync/host', 'sync/workspace-io', 'sync/s3-setup', 'sync/s3-store', 'journal', 'save-file'].map((p) => `export * from './src/main/${p}';`).join('\n'), 'm.cjs'));
const fake = await startFakeS3();
const SENTINEL = `NEURON-SENTINEL-${randomBytes(12).toString('hex')}`;
const codec = (available = true) => ({
  available,
  encrypt: (v) => Buffer.from(Buffer.from(v).map((b) => b ^ 0x5a)),
  decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
});
let passed = 0;
async function test(name, fn) {
  fake.reset();
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}`); throw error; }
}

// Everything that comes back from the sync process, and everything it prints.
const seen = [];
const children = new Set();
function spawnWorker() {
  const child = fork(workerFile, [], { env: { ...process.env, NEURON_SYNC_WORKER: '1' }, serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.add(child);
  child.stdout.on('data', (d) => seen.push(String(d)));
  child.stderr.on('data', (d) => seen.push(String(d)));
  child.on('exit', () => children.delete(child));
  return {
    port: { postMessage: (msg) => child.send(msg), onMessage: (f) => child.on('message', (msg) => { seen.push(JSON.stringify(msg, (_k, v) => v instanceof Uint8Array || v?.type === 'Buffer' ? '[bytes]' : v)); f(msg); }) },
    kill: () => child.kill(),
    onExit: (f) => child.on('exit', f),
  };
}
/** Every file under `dir`, as text. */
const treeText = (dir) => fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }))
  .map((p) => join(dir, p)).filter((p) => fs.statSync(p).isFile()).map((p) => fs.readFileSync(p).toString('latin1')).join('\n') : '';

try {
  await test('the S3 location: checked in main, nothing defaulted, blank endpoint is AWS for the typed region', () => {
    const base = { kind: 's3', endpoint: '', region: 'eu-west-2', bucket: 'my-notes' };
    assert.deepEqual(m.parseS3Target(base), { kind: 's3', endpoint: 'https://s3.eu-west-2.amazonaws.com', region: 'eu-west-2', bucket: 'my-notes' });
    assert.deepEqual(m.parseS3Target({ ...base, endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', prefix: 'neuron', spkiPin: '' }),
      { kind: 's3', endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', bucket: 'my-notes', prefix: 'neuron/' });
    for (const [bad, message] of [
      [{ ...base, region: '' }, /region/], [{ ...base, bucket: '' }, /bucket/], [{ ...base, bucket: 'UPPER' }, /bucket/],
      [{ ...base, endpoint: 'https://s3.example.com/path' }, /plain origin/], [{ ...base, endpoint: 'ftp://x' }, /https/],
      [{ ...base, endpoint: 'https://u:p@s3.example.com' }, /plain origin/], [{ ...base, prefix: '../up' }, /prefix/],
      [{ ...base, spkiPin: 'not-a-pin' }, /pin/], [{ ...base, kind: 'folder' }, /Not an S3/], [{ ...base, extra: 1 }, /Not an S3/],
      [{ ...base, region: 7 }, /Not an S3/], [null, /Not an S3/], ['s3', /Not an S3/],
    ]) assert.throws(() => m.parseS3Target(bad), message, JSON.stringify(bad));
    assert.equal(m.parseS3Credentials({ accessKeyId: 'AKIA', secretAccessKey: 's', sessionToken: 't' }), null, 'no session token from a page');
    for (const bad of [{ accessKeyId: '', secretAccessKey: 's' }, { accessKeyId: 'a b', secretAccessKey: 's' }, { accessKeyId: 'a' }, 'key', null]) assert.equal(m.parseS3Credentials(bad), null);
  });

  await test('the access key: keychain-wrapped in credentials.json, refused without a keychain, bound once the workspace syncs', () => {
    const userData = join(scratch, 'keys');
    const keys = new m.S3CredentialStore(userData, codec());
    const target = m.parseS3Target({ kind: 's3', endpoint: fake.endpoint, region: 'us-east-1', bucket: 'bound-bucket' });
    assert.equal(keys.has('ws'), false);
    assert.throws(() => new m.S3CredentialStore(userData, codec(false)).save('ws', { accessKeyId: 'AKIA', secretAccessKey: SENTINEL }), /keychain/i);
    assert.equal(fs.existsSync(join(userData, 'sync', 'credentials.json')), false, 'nothing written without a keychain');
    keys.save('ws', { accessKeyId: 'AKIAONE', secretAccessKey: SENTINEL });
    assert.equal(keys.has('ws'), true);
    const file = fs.readFileSync(join(userData, 'sync', 'credentials.json'), 'utf8');
    assert.ok(!file.includes(SENTINEL) && !file.includes('AKIAONE') && !file.includes('ws'), 'ciphertext only, no paths');
    assert.deepEqual(keys.forStore('ws', target, false), { accessKeyId: 'AKIAONE', secretAccessKey: SENTINEL });
    assert.throws(() => keys.forStore('ws', target, true), /another endpoint or bucket/, 'a syncing workspace needs the key bound to its store');
    keys.bind('ws', target);
    assert.equal(keys.forStore('ws', target, true).secretAccessKey, SENTINEL);
    assert.throws(() => keys.forStore('ws', { ...target, endpoint: 'https://elsewhere.example' }, true), /another endpoint or bucket/);
    assert.throws(() => keys.forStore('ws', { ...target, bucket: 'other-bucket' }, true), /another endpoint or bucket/);
    assert.throws(() => new m.S3CredentialStore(userData, codec(false)).forStore('ws', target, false), /keychain/);
    keys.clear('ws');
    assert.equal(keys.has('ws'), false);
    assert.equal(keys.forStore('ws', target, false), null);
  });

  await test('the saved certificate pin reaches the TLS agents', () => {
    const config = { kind: 's3', endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'pinned', spkiPin: 'not-a-pin' };
    assert.throws(() => m.createS3Store(config, { accessKeyId: 'AKIA', secretAccessKey: 's' }), /certificate pin/);
  });

  await test('D45 schedule (fake clock): a burst after focus or an edit, backing off to the idle interval; folders keep the rescan', async () => {
    let clock = 0;
    const timers = [];
    const fakeTimers = {
      setTimeout: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
      clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    };
    const settle = () => new Promise((r) => setImmediate(r));
    const advance = async (ms) => {
      const end = clock + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((x, y) => x.at - y.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        clock = due.at; due.fn();
        for (let i = 0; i < 5; i++) await settle();
      }
      clock = end;
    };
    const hostFor = (store) => {
      const passes = [];
      const h = new m.SyncHost({ spawn: () => assert.fail('no worker'), io: { list: async () => [] }, userData: scratch, codec: codec(), readIgnore: async () => '', timers: fakeTimers, now: () => clock });
      h.openArgs = { store };
      h.ensureOpen = async () => {};
      h.call = async (method) => { assert.equal(method, 'sync'); passes.push(clock); return { report: { status: 'synced', uploaded: 0, applied: [] }, newKeys: [] }; };
      return { h, passes };
    };
    const s3 = hostFor({ kind: 's3', config: {}, credentials: {} });
    await s3.h.pass(); await settle();
    await advance(60 * 60_000);
    const gaps = s3.passes.slice(1).map((t, i) => t - s3.passes[i]);
    assert.deepEqual(gaps.slice(0, 5), [15_000, 30_000, 60_000, 120_000, 240_000], 'a short burst, doubling');
    assert.ok(gaps.slice(5).every((g) => g === m.S3_POLL.idleMs), 'then the idle interval only');
    assert.ok(m.S3_POLL.idleMs >= 5 * 60_000 && m.S3_POLL.idleMs <= 10 * 60_000);
    assert.ok(s3.passes.length <= 17, `an idle hour lists at most ~17 times, not every 30-60 s (${s3.passes.length})`);
    // Focus: a pass now and a new burst; focus again right away only restarts the burst.
    const before = s3.passes.length;
    s3.h.focus(); await settle(); await settle();
    assert.equal(s3.passes.length, before + 1, 'focus passes at once');
    for (let i = 0; i < 10; i++) { await advance(1_000); s3.h.focus(); await settle(); }
    assert.equal(s3.passes.length, before + 1, 'switching windows does not multiply LIST requests');
    await advance(15_000);
    assert.equal(s3.passes.length, before + 2, 'the burst restarted');
    // An edit restarts the burst too, after the quiet period.
    await advance(60 * 60_000);
    const idle = s3.passes.length;
    s3.h.touch(); await advance(m.SCHEDULE.quietMs);
    assert.equal(s3.passes.length, idle + 1);
    await advance(15_000);
    assert.equal(s3.passes.length, idle + 2, 'the burst follows an edit');
    s3.h.stop();
    const folder = hostFor(join(scratch, 'store-folder'));
    await folder.h.pass(); await settle();
    folder.h.focus(); await settle();
    await advance(60 * 60_000);
    const folderGaps = folder.passes.slice(1).map((t, i) => t - folder.passes[i]);
    assert.equal(folder.passes.length, 7, 'focus does nothing for a folder store');
    assert.ok(folderGaps.every((g) => g === m.SCHEDULE.rescanMs), 'a folder store keeps the 10-minute rescan');
    folder.h.stop();
    assert.equal(timers.length, 0, 'stopped hosts leave no timers');
  });

  await test('V12/V13 gate: a planted secret appears in no reply, status, output, file or request', async () => {
    const dir = join(scratch, 'gate');
    const ws = join(dir, 'workspace'), userData = join(dir, 'userData');
    for (const d of [ws, userData]) fs.mkdirSync(d, { recursive: true });
    const journal = new m.WriteJournal(userData);
    const io = m.createWorkspaceIO({ root: ws, journal, queue: m.createSaveQueue(), trash: async (f) => fs.rmSync(f) });
    const keys = new m.S3CredentialStore(userData, codec());
    let configured = false;
    const statuses = [];
    const host = (extra = {}) => new m.SyncHost({
      spawn: spawnWorker, io, userData, codec: codec(), readIgnore: async () => '', onStatus: (s) => statuses.push(JSON.stringify(s)),
      s3Credentials: async (config) => keys.forStore('gate', config, configured), ...extra,
    });
    const target = m.parseS3Target({ ...fake.bucket('gate-bucket', join(dir, 'bucket')), endpoint: fake.endpoint });
    const errors = [];
    const refused = async (promise, pattern) => { const e = await promise.then(() => null, (x) => x); assert.ok(e, 'refused'); errors.push(e.message); assert.match(e.message, pattern); };

    // No key saved: refused, and nothing else is tried.
    await refused(host().probe(target), /access key is missing/);
    // Wrong key: the store's exact refusal.
    keys.save('gate', { accessKeyId: 'AKIAWRONGKEY', secretAccessKey: SENTINEL });
    const wrong = host();
    await refused(wrong.probe(target), /refused this access key/);
    wrong.stop();
    keys.save('gate', { accessKeyId: fake.credentials.accessKeyId, secretAccessKey: SENTINEL });
    // A store that ignores If-None-Match is refused by "Test connection", with the exact text.
    fake.flags.ignoreIfNoneMatch = true;
    const tester = host();
    await refused(tester.probe(target), /ignores conditional writes \(If-None-Match\)/);
    fake.flags.ignoreIfNoneMatch = false;
    await tester.probe(target);
    tester.stop();

    // Set up, then a pass with a note.
    const h = host();
    const made = await h.create(target, 'Gate device');
    keys.bind('gate', target); configured = true;
    fs.writeFileSync(join(ws, 'note.md'), '# planted note\n');
    await h.start(made.config);
    const status = await h.pass();
    assert.equal(status.state, 'idle', status.reason);
    assert.ok(fs.readdirSync(join(dir, 'bucket', 'log'), { recursive: true }).length > 1, 'commits reached the bucket');
    h.stop();

    const everything = [seen.join('\n'), statuses.join('\n'), errors.join('\n'), treeText(userData), treeText(join(dir, 'bucket')),
      JSON.stringify(fake.log), JSON.stringify(made)].join('\n');
    assert.ok(seen.length > 0 && fake.log.length > 0, 'something was captured');
    assert.ok(!everything.includes(SENTINEL), 'the secret appears nowhere');
    assert.ok(!treeText(userData).includes(fake.credentials.accessKeyId), 'the key id is not stored in plaintext either');
  });

  console.log(`sync-s3-setup: ${passed} checks passed`);
} finally {
  // A killed worker can hold files under scratch for a moment on Windows: wait for it.
  await Promise.all([...children].map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));
  await fake.close();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}

// Sync Phase 1 (B2): the app-side wiring, end to end without Electron. Two
// "devices", each with its own workspace folder, write journal, trash, keychain
// stand-in and SyncHost, share one FolderStore. The worker runs as a real child
// process (a Node fork standing in for Electron's utilityProcess) and reaches
// the workspace only through the host's WorkspaceIO.
// Run: node tools/unit/sync-wiring.test.mjs
import './helpers/fixed-node.mjs';
import { build } from 'esbuild';
import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { root, storeUnderTest } from './sync-test-helpers.mjs';
import { startTestServer } from './helpers/neuron-server.mjs';

// `--store=s3|graph|dropbox|drive`: the same scenarios with the devices' worker talking to
// a fake server (over loopback http) that serves the store directory as a bucket or
// app folder. OAuth tokens reach the worker from the host on demand.
// `--store=server`: the real Neuron Server, its object directory being the store
// directory; each device enrols its own key before its first store call.
const { STORE, fake } = await storeUnderTest();
const TOKEN = 'wiring-store';
const scratch = fs.mkdtempSync(join(root, 'tools', `.sync-wiring-${STORE}-`));
const server = STORE === 'server' ? await startTestServer({ dataDir: join(scratch, 'server-data'), objectsDir: join(scratch, 'store') }) : null;
const bundle = async (contents, file) => {
  const out = join(scratch, file);
  await build({ stdin: { contents, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent' });
  return out;
};
const workerFile = await bundle(`import './src/main/sync/worker';`, 'worker.cjs');
const m = createRequire(import.meta.url)(await bundle(
  ['sync/host', 'sync/workspace-io', 'sync/ignore', 'journal', 'save-file'].map((p) => `export * from './src/main/${p}';`).join('\n'), 'host.cjs'));

let passed = 0;
/** Kill a device's live worker (starting one first: a pass that moved data already replaced the last). */
async function killWorker(d) {
  await d.host.devices();
  const worker = d.workers.at(-1);
  const exited = new Promise((resolve) => worker.onExit(resolve));
  worker.kill();
  await exited;
}
const children = new Set();
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}`); throw error; }
}

// A keychain stand-in: reversible, and the plaintext never appears in the file.
const codec = (available = true) => ({
  available,
  encrypt: (v) => Buffer.from(Buffer.from(v).map((b) => b ^ 0x5a)),
  decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
});

function spawnWorker() {
  const child = fork(workerFile, [], { env: { ...process.env, NEURON_SYNC_WORKER: '1' }, serialization: 'advanced', stdio: 'inherit' });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return {
    port: { postMessage: (msg) => child.send(msg), onMessage: (f) => child.on('message', f) },
    kill: () => child.kill(),
    onExit: (f) => child.on('exit', f),
  };
}

function device(name, store, options = {}) {
  const dir = join(scratch, name);
  const ws = join(dir, 'workspace'), userData = join(dir, 'userData'), trash = join(dir, 'trash');
  for (const d of [ws, userData, trash]) fs.mkdirSync(d, { recursive: true });
  const journal = new m.WriteJournal(userData);
  let trashed = 0;
  const control = { slow: 0 }; // ms each workspace listing takes, so a test can hold a pass inside the engine
  const real = m.createWorkspaceIO({
    root: ws, journal, queue: m.createSaveQueue(),
    trash: async (file) => { fs.renameSync(file, join(trash, `${trashed++}`)); },
  });
  const io = { ...real, list: async () => { if (control.slow) await new Promise((r) => setTimeout(r, control.slow)); return real.list(); } };
  const statuses = [];
  const workers = [];
  const host = new m.SyncHost({
    spawn: () => { const w = spawnWorker(); workers.push(w); return w; }, io, userData, codec: codec(options.keychain ?? true),
    readIgnore: async () => { try { return fs.readFileSync(join(ws, '.neuron', 'sync-ignore'), 'utf8'); } catch { return ''; } },
    onStatus: (s) => statuses.push(s),
    timers: options.timers,
    now: options.now,
    s3Credentials: async () => fake?.credentials ?? null,
    oauthToken: async () => TOKEN,
  });
  const file = (p) => join(ws, ...p.split('/'));
  if (server) {
    let enrolled = null; // once; a device without a keychain has no key to enrol
    const enrol = () => enrolled ??= host.device().then((d) => server.enroll(d.deviceId, d.signPub)).catch(() => null);
    for (const method of ['create', 'start', 'pairNewStart']) {
      const original = host[method].bind(host);
      host[method] = async (...args) => { await enrol(); return original(...args); };
    }
  }
  return {
    ws, userData, trash, journal, host, statuses, store, workers, control,
    write(p, text) { fs.mkdirSync(join(file(p), '..'), { recursive: true }); fs.writeFileSync(file(p), text); },
    read(p) { try { return fs.readFileSync(file(p), 'utf8'); } catch { return null; } },
    async pass() { const status = await host.pass(); assert.ok(['idle'].includes(status.state), `${name}: ${status.state} ${status.reason ?? ''}`); return status; },
  };
}

try {
  await test('ignore rules: comments, negation, anchoring, folders, ** and case', () => {
    const { match, dropped } = m.parseIgnore([
      '# comment', '', 'drafts/', '/top.md', '*.log', '!keep.log', 'docs/**/secret.md', 'a?c.txt', '**/cache/**', '*'.repeat(20),
    ].join('\n'));
    assert.equal(dropped, 1, 'a pattern with too many wildcards is dropped, not compiled');
    const cases = {
      'drafts/x.md': true, 'notes/drafts/x.md': true, 'drafts.md': false,
      'top.md': true, 'sub/top.md': false,
      'a.log': true, 'x/y/a.log': true, 'keep.log': false, 'x/keep.log': false,
      'docs/secret.md': true, 'docs/a/b/secret.md': true, 'secret.md': false,
      'abc.txt': true, 'ac.txt': false, 'TOP.MD': true,
      'x/cache/y/z.md': true, 'cache.md': false, 'notes/plain.md': false,
    };
    for (const [p, expected] of Object.entries(cases)) assert.equal(!!match(p), expected, p);
    assert.match(match('drafts/x.md'), /sync-ignore \(drafts\/\)/);
  });

  await test('mass-change rule: over 50, or at least 10 that are over 20%', async () => {
    const { massChange } = createRequire(import.meta.url)(await bundle(`export * from './src/main/sync/planner';`, 'planner.cjs'));
    for (const [n, files, expected] of [[1, 1, false], [9, 9, false], [10, 40, true], [10, 50, false], [51, 100_000, true], [50, 100_000, false]]) {
      assert.equal(massChange(n, files), expected, `${n} of ${files}`);
    }
  });

  // The same directory either way: the folder itself, or the fake's bucket or app folder.
  const storeDir = join(scratch, 'store');
  fs.mkdirSync(storeDir, { recursive: true });
  const store = server ? { kind: 'neuron', endpoint: server.origin } : STORE === 'peer' ? { kind: 'peer', replica: storeDir, peers: [] } : !fake ? storeDir : STORE === 's3' ? fake.bucket(TOKEN, storeDir) : fake.store(TOKEN, storeDir);
  const a = device('a', store), b = device('b', store);
  let recoveryKey;
  let tablet; // the device paired below; kept running for the removal tests

  await test('create: device and workspace keys are wrapped by the keychain, the recovery key comes back once', async () => {
    const made = await a.host.create(store, 'Laptop');
    recoveryKey = made.recoveryKey;
    assert.match(recoveryKey, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$|^[0-9A-Z-]+$/);
    await a.host.start(made.config);
    const deviceFile = fs.readFileSync(join(a.userData, 'sync', 'device.json'), 'utf8');
    const keysFile = fs.readFileSync(join(a.userData, 'sync', made.config.workspaceId, 'keys.json'), 'utf8');
    const device = await a.host.device();
    assert.ok(!deviceFile.includes(device.signPriv) && !deviceFile.includes(device.boxPriv), 'no plaintext private key on disk');
    assert.ok(!keysFile.includes(recoveryKey.replace(/-/g, '')), 'no recovery key on disk');
    for (const f of ['neuron-sync.json', `devices/${device.deviceId}.json`]) assert.ok(fs.existsSync(join(storeDir,f)), f);
    a.config = made.config;
  });

  await test('a note written on one device reaches the other through the store, never in plaintext', async () => {
    a.write('notes/hello.md', '# Hello from A, a secret phrase');
    await a.pass();
    const config = await b.host.join(storeDir,recoveryKey, 'Desktop');
    assert.equal(config.workspaceId, a.config.workspaceId);
    await b.host.start(config);
    await b.pass();
    assert.equal(b.read('notes/hello.md'), '# Hello from A, a secret phrase');
    const everything = fs.readdirSync(storeDir,{ recursive: true }).filter((p) => fs.statSync(join(storeDir,p)).isFile())
      .map((p) => fs.readFileSync(join(storeDir,p)).toString('latin1')).join('\n');
    assert.ok(!everything.includes('secret phrase') && !everything.includes('hello.md'), 'store holds no file names or content in plaintext');
  });

  await test('edits go both ways; a remote overwrite is journalled first', async () => {
    b.write('notes/hello.md', '# Edited on B');
    await b.pass(); await a.pass();
    assert.equal(a.read('notes/hello.md'), '# Edited on B');
    const entries = a.journal.list(a.ws).filter((e) => e.writer === 'sync');
    assert.ok(entries.length >= 1, 'pre-image captured before the overwrite');
  });

  await test('a remote delete goes to the OS trash after capture, never unlink', async () => {
    a.write('notes/old.md', 'to be removed'); await a.pass(); await b.pass();
    assert.equal(b.read('notes/old.md'), 'to be removed');
    fs.rmSync(join(a.ws, 'notes', 'old.md')); await a.pass(); await b.pass();
    assert.equal(b.read('notes/old.md'), null);
    assert.equal(fs.readdirSync(b.trash).map((f) => fs.readFileSync(join(b.trash, f), 'utf8')).includes('to be removed'), true);
  });

  await test('conflict copies are counted for as long as they stay, not only in the pass that made them', async () => {
    a.write('notes/clash.md', 'base'); await a.pass(); await b.pass();
    a.write('notes/clash.md', 'from A'); b.write('notes/clash.md', 'from B');
    await a.pass(); await b.pass(); await a.pass(); await b.pass();
    const copies = (d) => d.host.current().conflictFiles ?? [];
    assert.ok(copies(a).length >= 1 && copies(b).length >= 1, 'both devices count the copy');
    await a.pass();
    assert.ok(copies(a).length >= 1, 'still counted on a pass that made no conflict');
    for (const p of copies(a)) fs.rmSync(join(a.ws, ...p.split('/')));
    await a.pass(); await b.pass();
    assert.equal(copies(a).length, 0); assert.equal(copies(b).length, 0, 'gone once deleted, everywhere');
  });

  await test('the worker is replaced after a pass that moved file contents (WASM memory cannot be wiped)', async () => {
    await a.host.devices();
    const before = a.workers.length;
    a.write('notes/recycle.md', 'moves through the worker'); await a.pass();
    assert.equal(a.workers.length, before, 'one worker for the pass');
    await a.host.devices();
    assert.equal(a.workers.length, before + 1, 'a fresh one for the next call');
    await a.pass();
    await a.host.devices();
    assert.equal(a.workers.length, before + 1, 'a pass that moved nothing keeps its worker');
  });

  await test('sync-ignore: an ignored folder is neither sent nor received, and never deleted elsewhere', async () => {
    a.write('private/a.md', 'A private'); await a.pass(); await b.pass();
    assert.equal(b.read('private/a.md'), 'A private');
    b.write('.neuron/sync-ignore', 'private/\n');
    b.write('private/b.md', 'B private');
    fs.rmSync(join(b.ws, 'private', 'a.md'));
    await b.pass(); await a.pass();
    assert.equal(a.read('private/a.md'), 'A private', 'deleting an ignored file on B does not delete it on A');
    assert.equal(a.read('private/b.md'), null, 'B does not send what it ignores');
    a.write('private/c.md', 'new on A'); await a.pass(); await b.pass();
    assert.equal(b.read('private/c.md'), null, 'B does not receive what it ignores');
    assert.equal(a.read('.neuron/sync-ignore'), null, 'the ignore file itself is per device');
    const report = b.host.current().report;
    assert.ok(report.notSynced.some((n) => n.path === 'private/b.md' && /sync-ignore/.test(n.reason)), 'listed as not synced');
  });

  await test('a worker that crashes is started again and reopened; the next pass completes', async () => {
    await killWorker(a);
    const before = a.workers.length;
    a.write('notes/after-crash.md', 'written after the worker died');
    await a.pass(); await b.pass();
    assert.ok(a.workers.length > before, 'a new worker');
    assert.equal(b.read('notes/after-crash.md'), 'written after the worker died');
  });

  await test('turning sync off and joining the same folder again resumes this device, writing nothing', async () => {
    const files = () => (fs.readdirSync(storeDir,{ recursive: true })).filter((p) => fs.statSync(join(storeDir,p)).isFile()).sort();
    b.host.stop();
    const before = files();
    const config = await b.host.join(storeDir,recoveryKey, 'Desktop');
    assert.deepEqual(files(), before, 'rejoining writes nothing to the store');
    await b.host.start(config);
    a.write('notes/after-rejoin.md', 'still syncing'); await a.pass(); await b.pass();
    assert.equal(b.read('notes/after-rejoin.md'), 'still syncing');
  });

  await test('pairing: both screens show the same code; once both confirm, the new device is added and syncs', async () => {
    const e = device('e', store);
    await e.host.pairNewStart(store, 'Tablet');
    const [request] = (await a.host.pairRequests()).filter((r) => r.label === 'Tablet');
    assert.ok(request, 'the old device sees the request');
    assert.equal((await e.host.pairNewPoll()).state, 'waiting', 'nothing to compare before the old device answers');
    await a.host.pairAddAccept(request.sid);
    const onNew = await e.host.pairNewPoll(), onOld = await a.host.pairAddPoll(request.sid);
    assert.equal(onNew.state, 'compare'); assert.equal(onOld.state, 'compare');
    assert.match(onNew.code, /^\d{6}$/);
    assert.equal(onNew.code, onOld.code, 'the same six digits on both screens');
    e.host.pairNewConfirm();
    assert.equal((await e.host.pairNewPoll()).state, 'compare', 'not added until the old device approves');
    await a.host.pairAddApprove(request.sid);
    const added = await e.host.pairNewPoll();
    assert.equal(added.state, 'added');
    assert.equal(added.config.workspaceId, a.config.workspaceId);
    assert.equal((await a.host.pairRequests()).some((r) => r.sid === request.sid), false, 'request gone');
    assert.equal(fs.readdirSync(join(storeDir,'mailbox')).length, 0, 'the mailbox is emptied');
    await e.host.start(added.config); await e.pass();
    assert.equal(e.read('notes/hello.md'), a.read('notes/hello.md'), 'the paired device has the workspace');
    e.write('notes/from-tablet.md', 'paired'); await e.pass(); await a.pass();
    assert.equal(a.read('notes/from-tablet.md'), 'paired', 'and its commits are accepted');
    tablet = e;
  });

  await test('pairing refuses a duplicated message, a reveal that does not open its commitment, and a swapped nonce', async () => {
    const mailbox = (msg) => { fs.mkdirSync(join(storeDir,'mailbox'), { recursive: true }); fs.writeFileSync(join(storeDir,'mailbox', `${'f'.repeat(31)}${Math.floor(Math.random() * 9)}.m`), JSON.stringify(msg)); };
    // A second hello in one session.
    const f = device('f', store);
    await f.host.pairNewStart(store, 'Phone');
    const [req] = (await a.host.pairRequests()).filter((r) => r.label === 'Phone');
    mailbox({ v: 1, sid: req.sid, step: 'hello', commit: 'ab'.repeat(32), label: 'Phone' });
    await assert.rejects(a.host.pairAddAccept(req.sid), /tampered/);
    await f.host.pairNewCancel();
    for (const n of fs.readdirSync(join(storeDir,'mailbox'))) fs.rmSync(join(storeDir,'mailbox', n));
    // A reveal for keys other than the committed ones.
    const g = device('g', store);
    await g.host.pairNewStart(store, 'Laptop 2');
    const [req2] = (await a.host.pairRequests()).filter((r) => r.label === 'Laptop 2');
    await a.host.pairAddAccept(req2.sid);
    mailbox({ v: 1, sid: req2.sid, step: 'reveal', boxPub: 'cd'.repeat(32), signPub: 'ef'.repeat(32), nonce: '12'.repeat(32) });
    await assert.rejects(a.host.pairAddPoll(req2.sid), /tampered/);
    await assert.rejects(a.host.pairAddApprove(req2.sid), /tampered/);
    await g.host.pairNewCancel();
    for (const n of fs.readdirSync(join(storeDir,'mailbox'))) fs.rmSync(join(storeDir,'mailbox', n));
    // The folder swaps the old device's nonce for its own: the old device notices.
    const k = device('k', store);
    await k.host.pairNewStart(store, 'Kiosk');
    const [req3] = (await a.host.pairRequests()).filter((r) => r.label === 'Kiosk');
    await a.host.pairAddAccept(req3.sid);
    for (const n of fs.readdirSync(join(storeDir,'mailbox'))) {
      if (JSON.parse(fs.readFileSync(join(storeDir,'mailbox', n), 'utf8')).step === 'nonce') fs.rmSync(join(storeDir,'mailbox', n));
    }
    mailbox({ v: 1, sid: req3.sid, step: 'nonce', nonce: '34'.repeat(32), deviceId: (await a.host.device()).deviceId });
    await assert.rejects(a.host.pairAddPoll(req3.sid), /tampered/);
    await k.host.pairNewCancel();
    for (const h of [f, g, k]) h.host.stop();
    assert.equal((await a.host.pairRequests()).length, 0);
  });

  await test('a join request nobody answers is withdrawn after ten minutes', async () => {
    let clock = 1_000_000;
    const t = device('t', store, { now: () => clock });
    await t.host.pairNewStart(store, 'Forgotten');
    assert.ok((await a.host.pairRequests()).some((r) => r.label === 'Forgotten'));
    clock += 9 * 60_000;
    assert.equal((await t.host.pairNewPoll()).state, 'waiting');
    clock += 2 * 60_000;
    assert.equal((await t.host.pairNewPoll()).state, 'cancelled');
    assert.equal((await a.host.pairRequests()).some((r) => r.label === 'Forgotten'), false, 'and it leaves the mailbox');
    t.host.stop();
  });

  await test('an action while a pass is running waits its turn instead of failing', async () => {
    a.control.slow = 600;
    const passing = a.host.pass();
    await new Promise((r) => setTimeout(r, 300)); // the pass is now inside the engine, waiting on the listing
    await a.host.clearAlarm(); // the engine refuses to overlap; the host queues it after the pass
    a.control.slow = 0;
    assert.equal((await passing).state, 'idle');
    assert.equal((await a.host.pass()).state, 'idle');
  });

  await test('removing a device: the recovery key is checked first, then every other device moves to a new key', async () => {
    const bId = (await b.host.device()).deviceId, aId = (await a.host.device()).deviceId, tId = (await tablet.host.device()).deviceId;
    const before = (await a.host.devices()).epoch;
    await assert.rejects(a.host.removeDevice(bId, 'not a recovery key'));
    assert.equal(fs.existsSync(join(storeDir,'keys', String(before + 1))), false, 'a wrong key writes nothing');
    await a.host.removeDevice(bId, recoveryKey);
    const next = before + 1;
    for (const id of [aId, tId, 'recovery']) assert.ok(fs.existsSync(join(storeDir,'keys', String(next), `${id}.env`)), `envelope for ${id}`);
    assert.equal(fs.existsSync(join(storeDir,'keys', String(next), `${bId}.env`)), false, 'none for the removed device');
    assert.equal((await a.host.devices()).epoch, next);

    const removed = await b.host.pass();
    assert.equal(removed.state, 'alarm');
    assert.match(removed.reason, /removed from sync/);

    a.write('notes/after-removal.md', 'only for the devices that stay'); await a.pass();
    await tablet.pass();
    assert.equal(tablet.read('notes/after-removal.md'), 'only for the devices that stay', 'a remaining device picks up the new key');
    const tabletKeys = JSON.parse(fs.readFileSync(join(tablet.userData, 'sync', a.config.workspaceId, 'keys.json'), 'utf8')).keys;
    assert.deepEqual(tabletKeys.map(([e]) => e), [1, next], 'and keeps it, wrapped');
    assert.equal(b.read('notes/after-removal.md'), null);
  });

  await test('after a removal: the removed device cannot be paired back; a recovery-key join and a new pairing both work', async () => {
    // The removed device asks to pair again under the same identity.
    await b.host.pairNewStart(store, 'Desktop again');
    const [again] = (await a.host.pairRequests()).filter((r) => r.label === 'Desktop again');
    await a.host.pairAddAccept(again.sid);
    await b.host.pairNewPoll();
    await assert.rejects(a.host.pairAddApprove(again.sid), /removed from sync and cannot be added again/);
    await a.host.pairAddCancel(again.sid); await b.host.pairNewCancel();
    // A new device joins with the recovery key: it opens every epoch.
    const r = device('r', store);
    const config = await r.host.join(storeDir,recoveryKey, 'Rescue');
    await r.host.start(config); await r.pass();
    assert.equal(r.read('notes/after-removal.md'), 'only for the devices that stay');
    // And a new device pairs: the old device writes it an envelope for every epoch.
    const p = device('p', store);
    await p.host.pairNewStart(store, 'Phone 2');
    const [req] = (await a.host.pairRequests()).filter((x) => x.label === 'Phone 2');
    await a.host.pairAddAccept(req.sid);
    await p.host.pairNewPoll(); await a.host.pairAddPoll(req.sid);
    p.host.pairNewConfirm();
    await a.host.pairAddApprove(req.sid);
    const added = await p.host.pairNewPoll();
    assert.equal(added.state, 'added');
    await p.host.start(added.config); await p.pass();
    assert.equal(p.read('notes/after-removal.md'), 'only for the devices that stay');
    r.host.stop(); p.host.stop();
  });

  await test('a removal that fails leaves no key in use: when another device rotates later, this one follows', async () => {
    const tId = (await tablet.host.device()).deviceId;
    const victim = (await a.host.devices()).devices.find((d) => d.active && !d.self && d.deviceId !== tId);
    assert.ok(victim, 'a device to remove');
    const target = (await a.host.devices()).epoch + 1;
    await assert.rejects(a.host.removeDevice(victim.deviceId, 'not a recovery key'));
    await killWorker(a); // the next worker is opened from keys.json
    await tablet.host.removeDevice(victim.deviceId, recoveryKey); // the same target epoch, from another device
    assert.equal((await tablet.host.devices()).epoch, target);
    tablet.write('notes/after-second-rotation.md', 'from the tablet, under the new key'); await tablet.pass();
    await a.pass();
    assert.equal(a.read('notes/after-second-rotation.md'), 'from the tablet, under the new key');
    const file = JSON.parse(fs.readFileSync(join(a.userData, 'sync', a.config.workspaceId, 'keys.json'), 'utf8'));
    assert.deepEqual(file.keys.map(([e]) => e), [1, 2, target]);
    assert.equal(file.pending, undefined, 'the unused key is gone once that epoch is held');
  });

  await test('an unreadable ignore file pauses the pass instead of syncing what was meant to stay', async () => {
    const c = device('c', store);
    c.host.deps.readIgnore = async () => { throw new Error('EACCES'); };
    const config = await c.host.join(storeDir,recoveryKey, 'Third');
    await c.host.start(config);
    const status = await c.host.pass();
    assert.equal(status.state, 'paused');
    assert.match(status.reason, /EACCES/);
    c.host.stop();
  });

  await test('no keychain: sync refuses to set up, with the existing message', async () => {
    const d = device('d', store, { keychain: false });
    await assert.rejects(d.host.join(storeDir,recoveryKey, 'No keychain'), /keychain/i);
    assert.equal(fs.existsSync(join(d.userData, 'sync', 'device.json')), false);
    d.host.stop();
  });

  await test('D39: packaged builds do not offer sync until its gates pass (opt-in only)', () => {
    // Main's sync wiring lives in its IPC module.
    const main = fs.readFileSync(join(root, 'src/main/ipc/sync.ts'), 'utf8');
    assert.match(main, /function syncEnabled\(\): boolean \{\s*return !app\.isPackaged \|\| process\.env\.NEURON_EXPERIMENTAL_SYNC === '1';\s*\}/);
    for (const [where, pattern] of [
      ['setup, join and actions', /entry\.kind !== 'settings' \|\| typeof dir !== 'string' \|\| !syncEnabled\(\)\) return null;/],
      ['the list', /entry\.kind !== 'settings' \|\| !syncEnabled\(\)\) return \[\];/],
      ['starting sync', /if \(!journal \|\| !syncEnabled\(\)\) return;/],
      ['the Settings section', /'sync:available', \(event\) => entryOf\(event\)\?\.kind === 'settings' && syncEnabled\(\)/],
    ]) assert.match(main, pattern, where);
  });

  await test('the worker reaches the workspace only through main', () => {
    const source = fs.readFileSync(join(root, 'src/main/sync/worker.ts'), 'utf8');
    for (const banned of ['../journal', '../save-file', '../safe-fs', './workspace-io', "from 'electron'", "'node:fs'", "'fs'"]) assert.ok(!source.includes(banned), banned);
  });

  await test('schedule: edits wait for quiet, but never past the maximum delay; one pass at a time', async () => {
    let clock = 0;
    const timers = [];
    const fake = {
      setTimeout: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
      clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    };
    let passes = 0;
    const h = new m.SyncHost({ spawn: spawnWorker, io: {}, userData: scratch, codec: codec(), readIgnore: async () => '', timers: fake, now: () => clock });
    h.pass = async () => { passes++; return {}; };
    const advance = (ms) => { clock += ms; for (const t of [...timers].sort((x, y) => x.at - y.at)) if (t.at <= clock) { timers.splice(timers.indexOf(t), 1); t.fn(); } };
    h.touch(); advance(10_000); h.touch(); advance(10_000); h.touch();
    assert.equal(passes, 0, 'still typing: no pass yet');
    advance(m.SCHEDULE.quietMs);
    assert.equal(passes, 1, 'one pass after things go quiet');
    for (let i = 0; i < 40; i++) { h.touch(); advance(10_000); }
    assert.ok(passes >= 2, 'constant edits still pass by the maximum delay');
    h.stop(); h.touch(); advance(m.SCHEDULE.maxDelayMs);
    const after = passes; advance(m.SCHEDULE.maxDelayMs);
    assert.equal(passes, after, 'stopped: no more passes');
  });

  if (fake && STORE !== 's3') assert.ok(fake.requests.some((r) => r.authorization === `Bearer ${TOKEN}`), 'the worker used the OAuth store, with the host\'s token');
  a.host.stop(); b.host.stop(); tablet?.host.stop();
  console.log(`sync-wiring (${STORE} store): ${passed} checks passed`);
} finally {
  // A killed worker can hold files under scratch for a moment on Windows: wait for it.
  await Promise.all([...children].map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));
  await fake?.close();
  await server?.close();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}

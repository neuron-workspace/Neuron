// The escape hatch (T-080d): tools/scripts/neuron-decrypt.mjs recovers a real
// synced folder (two devices, an edit, a delete, a device removal and key
// rotation) with only Node and libsodium, byte for byte. A wrong key and a
// tampered folder fail with clear messages and write nothing.
// Run: node tools/unit/sync-decrypt.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { loadSync, root } from './sync-test-helpers.mjs';

const s = await loadSync('sync-decrypt');
const enc = new TextEncoder();
const script = path.join(root, 'tools', 'scripts', 'neuron-decrypt.mjs');
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-decrypt-'));
let passed = 0, outs = 0;
async function test(name, fn) { await fn(); passed++; console.log(`  ok  ${name}`); }

class Workspace {
  files = new Map(); tick = 1;
  edit(p, value) { this.files.set(p, { bytes: typeof value === 'string' ? enc.encode(value) : value, mtimeMs: ++this.tick }); }
  delete(p) { this.files.delete(p); }
  async list() { return [...this.files].map(([p, f]) => ({ path: p, size: f.bytes.length, mtimeMs: f.mtimeMs })); }
  async read(p) { return this.files.get(p)?.bytes.slice() ?? null; }
  async write(p, b) { this.edit(p, b); return { path: p, conflict: false }; }
  async remove(p) { this.delete(p); return { success: true }; }
}

async function pass(d) {
  let result = await d.engine.syncOnce();
  if (result.status === 'approval-required') { await d.engine.approveMassChange(result.massChange.token); result = await d.engine.syncOnce(); }
  assert.equal(result.status, 'synced', JSON.stringify(result));
}

/** Runs the script; the key goes through the environment or stdin, never the command line. */
function decrypt(store, key, { via = 'env', extra = [] } = {}) {
  const out = path.join(tmp, `out-${++outs}`);
  const args = [script, '--store', store, '--out', out, ...extra, ...(via === 'stdin' ? ['--recovery-key', '-'] : [])];
  const env = { ...process.env, NEURON_RECOVERY_KEY: via === 'env' ? key : '' };
  const r = spawnSync(process.execPath, args, { input: via === 'stdin' ? key : '', env, encoding: 'utf8', timeout: 60_000 });
  return { ...r, out };
}

/** Every file under dir, as relative path -> bytes. */
function tree(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), name); else out[name] = fs.readFileSync(path.join(d, e.name));
    }
  };
  walk(dir, '');
  return out;
}
const empty = (dir) => !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;

try {
  // --- a real synced folder ---------------------------------------------------
  const remote = path.join(tmp, 'remote');
  fs.mkdirSync(remote);
  const store = new s.FolderStore(remote), recoveryKey = s.generateRecoveryKey();
  const devices = [];
  for (let i = 0; i < 3; i++) {
    const device = s.generateDeviceKeys(), workspace = new Workspace();
    const credentials = i === 0 ? await s.createRemote(store, device, recoveryKey, `Device ${i}`) : await s.joinWithRecoveryKey(store, device, recoveryKey, `Device ${i}`);
    const options = { ...credentials, store, state: new s.StateStore(path.join(tmp, `state-${i}`)), device, workspace, now: () => Date.UTC(2026, 10, 26) };
    devices.push({ device, workspace, options, engine: new s.SyncEngine(options) });
  }
  const [a, b, c] = devices;
  const big = new Uint8Array(3 * 1024 * 1024 + 12345);
  for (let i = 0; i < big.length; i += 65536) big.set(s.sodium().randombytes_buf(Math.min(65536, big.length - i)), i);
  a.workspace.edit('notes/one.md', 'first version');
  a.workspace.edit('two.md', 'to be deleted');
  a.workspace.edit('Ünïcode name.md', 'NFC name');
  a.workspace.edit('data/big.bin', big);
  await pass(a); await pass(b); await pass(c);
  b.workspace.edit('notes/one.md', 'edited on B');
  b.workspace.delete('two.md');
  await pass(b); await pass(a);
  await a.engine.removeDevice(c.device.deviceId, recoveryKey, 2, s.generateWorkspaceKey());
  a.workspace.edit('after-rotation.md', 'written under epoch 2');
  await pass(a); await pass(b); await pass(a);
  assert.deepEqual([...b.workspace.files.keys()].sort(), [...a.workspace.files.keys()].sort());
  const keyText = s.formatRecoveryKey(recoveryKey);
  const expected = Object.fromEntries([...a.workspace.files].map(([p, f]) => [p.normalize('NFC'), Buffer.from(f.bytes)]));

  await test('recovers every current file byte for byte (key from the environment)', async () => {
    const r = decrypt(remote, keyText);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(tree(r.out), expected);
    assert.match(r.stdout, /Verified \d+ signed commits from 3 devices \(epochs 1-2\)/);
    assert.ok(!tree(r.out)['two.md'], 'the deleted file stays deleted');
  });

  await test('key from stdin, lower case and without hyphens; --history writes every version', async () => {
    const r = decrypt(remote, `${keyText.replace(/-/g, '').toLowerCase()}\n`, { via: 'stdin', extra: ['--history'] });
    assert.equal(r.status, 0, r.stderr);
    const files = tree(r.out);
    for (const [p, bytes] of Object.entries(expected)) assert.deepEqual(files[p], bytes);
    const history = Object.entries(files).filter(([p]) => p.startsWith('.neuron-history/'));
    const one = history.filter(([p]) => p.startsWith('.neuron-history/notes/one ')).map(([, b]) => b.toString()).sort();
    assert.deepEqual(one, ['edited on B', 'first version']);
    assert.ok(history.some(([p, b]) => p.startsWith('.neuron-history/two ') && b.toString() === 'to be deleted'), 'deleted files keep their history');
  });

  await test('a wrong recovery key (valid, or with a typo) is refused and writes nothing', async () => {
    const other = decrypt(remote, s.formatRecoveryKey(s.generateRecoveryKey()));
    assert.equal(other.status, 2);
    assert.match(other.stderr, /does not open this sync folder/);
    assert.ok(empty(other.out));
    const typo = keyText.slice(0, 5) + (keyText[5] === 'A' ? 'B' : 'A') + keyText.slice(6);
    const r = decrypt(remote, typo);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /typo/);
    assert.ok(empty(r.out));
    const none = decrypt(remote, '');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /No recovery key/);
  });

  /** A copy of the folder with one object changed by `edit`. */
  function tampered(name, edit) {
    const dir = path.join(tmp, `tampered-${++outs}`);
    fs.cpSync(remote, dir, { recursive: true });
    const file = path.join(dir, ...name.split('/'));
    fs.writeFileSync(file, edit(fs.readFileSync(file)));
    return dir;
  }
  const flip = (offset) => (bytes) => { const copy = Buffer.from(bytes); copy[offset < 0 ? copy.length + offset : offset] ^= 1; return copy; };

  await test('a tampered commit, blob, envelope or discovery object fails verification and writes nothing', async () => {
    const commit = fs.readdirSync(path.join(remote, 'log', b.device.deviceId)).map((n) => `log/${b.device.deviceId}/${n}`)[0];
    // A blob of a current file (an old version's blob is only read with --history).
    const blob = s.blobName(s.blobId(enc.encode('written under epoch 2'), s.deriveSubkey(a.options.keys.get(2), 'blobid')));
    assert.ok(fs.existsSync(path.join(remote, ...blob.split('/'))));
    const cases = [
      ['neuron-sync.json', () => Buffer.alloc(513, ' '), /larger than its format allows/],
      [commit, flip(40), /signature of log\/.* does not verify/],
      [commit, flip(-1), /signature of log\/.* does not verify/],
      [blob, flip(100), /does not authenticate/],
      [blob, (bytes) => bytes.subarray(0, bytes.length - 17), /blob|message|does not/],
      ['keys/2/recovery.env', flip(-3), /does not open|binding/],
      [`devices/${a.device.deviceId}.json`, (bytes) => Buffer.from(bytes.toString().replace(/"signPub":"(.)/, (_, c) => `"signPub":"${c === '0' ? '1' : '0'}`)), /does not derive its own device id/],
    ];
    for (const [name, edit, message] of cases) {
      const r = decrypt(tampered(name, edit), keyText);
      assert.notEqual(r.status, 0, `${name}: accepted`);
      assert.match(r.stderr, message, name);
      assert.ok(empty(r.out), `${name}: wrote output`);
    }
    // A missing commit in the middle of a device's log is a gap, not a silent skip.
    const gap = path.join(tmp, `gap-${++outs}`);
    fs.cpSync(remote, gap, { recursive: true });
    fs.rmSync(path.join(gap, ...commit.split('/')));
    const r = decrypt(gap, keyText);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /gap|missing|predecessor/);
  });

  await test('signed but unsafe paths are never written outside --out; content is kept under a safe name', async () => {
    const view = await s.verifyRemote(store, a.options);
    const key = a.options.keys.get(2);
    const changes = [];
    for (const [p, value] of [['../escape.md', 'outside'], ['.git/hooks/post-checkout', 'hook'], ['con.md', 'device'], ['a/../../b.md', 'dots']]) {
      const bytes = enc.encode(value), blobKey = s.blobKeyFor(bytes, s.deriveSubkey(key, 'blobkey'));
      const id = s.blobId(bytes, s.deriveSubkey(key, 'blobid'));
      await store.putOnce(s.blobName(id), s.encodeBlob(bytes, blobKey));
      changes.push({ path: p, kind: 'put', base: null, mode: 'file', content: { chunks: [{ blobId: id, blobKey: s.toHex(blobKey), size: bytes.length }], size: bytes.length, sha: id } });
    }
    const seq = view.hwm[a.device.deviceId] + 1;
    await store.putOnce(s.logName(a.device.deviceId, seq), s.encodeCommit({ workspaceId: a.options.workspaceId, epoch: 2, seq,
      body: { parents: view.heads, seenVector: view.hwm, epoch: 2, time: Date.UTC(2026, 10, 27), changes, deviceOps: [] } }, key, a.device));
    const r = decrypt(remote, keyText);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(tmp, 'escape.md')) && !fs.existsSync(path.join(tmp, 'b.md')));
    const files = tree(r.out);
    for (const p of Object.keys(files)) assert.ok(!/(^|\/)\.git\//i.test(p) && !/^con\./i.test(p), p);
    const recovered = Object.entries(files).filter(([p]) => p.startsWith('Recovered ') || p.includes(' (recovered, ')).map(([, bytes]) => bytes.toString()).sort();
    assert.deepEqual(recovered, ['device', 'dots', 'hook', 'outside']);
    assert.equal((r.stdout.match(/Unsafe name kept under a safe one/g) ?? []).length, 4);
    for (const [p, bytes] of Object.entries(expected)) assert.deepEqual(files[p], bytes);
  });

  await test('refuses a non-empty output folder and a folder that is not a sync folder', async () => {
    const busy = path.join(tmp, 'busy');
    fs.mkdirSync(busy); fs.writeFileSync(path.join(busy, 'keep.txt'), 'mine');
    const r = spawnSync(process.execPath, [script, '--store', remote, '--out', busy], { env: { ...process.env, NEURON_RECOVERY_KEY: keyText }, encoding: 'utf8' });
    assert.equal(r.status, 4);
    assert.deepEqual(fs.readdirSync(busy), ['keep.txt']);
    const notStore = decrypt(busy, keyText);
    assert.equal(notStore.status, 3);
    assert.match(notStore.stderr, /not a Neuron sync folder/);
  });

  console.log(`sync-decrypt: ${passed} tests passed`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort, like the other sync tests */ }
}

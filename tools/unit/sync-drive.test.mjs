// Google Drive store against its fake (fake-drive.mjs startFakeGoogleDrive): the
// ObjectStore contract, duplicate-name races (one winner, every device agrees, also
// after a lost answer and with tied createdTime), folder find-or-create with
// duplicates, paging, maxBytes, faults, the 401 -> one refresh path, multipart vs
// resumable uploads, and the join hint. Engine and wiring run with --store=drive.
import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { loadSync, root } from './sync-test-helpers.mjs';
import { startFakeGoogleDrive } from './helpers/fake-drive.mjs';
import { startFakeOAuth } from './helpers/fake-oauth.mjs';

const s = await loadSync('sync-drive');
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-drive-'));
const enc = new TextEncoder();
const text = (b) => b === null ? null : Buffer.from(b).toString();
const SECRETS = ['secret', 'old-access', 'access-secret'];
const clean = (e) => { for (const x of SECRETS) assert.ok(!String(e?.stack ?? e).includes(x), `no token in: ${e?.message}`); return true; };
let dirs = 0;
const newDir = () => { const d = path.join(tmp, `d${++dirs}`); fs.mkdirSync(d); return d; };
const sleeps = [];
const retry = { attempts: 3, backoffMs: 1, sleep: async (ms) => { sleeps.push(ms); } };
const fake = await startFakeGoogleDrive();
const oauth = await startFakeOAuth();
/** A device: its own store (and token) on the shared account directory. */
const device = (dir, token) => s.createOAuthStore(fake.store(token, dir), async () => token, { retry });
const upload = /^(POST|PUT) \/upload\//;

try {
  // Contract: fail-if-exists, limits, listing order and paging, prefixes, mailbox-only removal.
  {
    const dir = newDir(), store = device(dir, 'drive-secret');
    assert.deepEqual(await store.list(''), [], 'no folder yet: empty');
    assert.equal(await store.get('neuron-sync.json', 10), null);
    assert.equal(fake.folders(dir).length, 0, 'reads never create the folder');
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('hello')), 'created');
    assert.equal(fake.folders(dir).length, 1);
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('hello')), 'exists');
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('other')), 'exists');
    assert.equal(fake.copies(dir, 'neuron-sync.json').length, 1);
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    await assert.rejects(store.get('neuron-sync.json', 4), (e) => e.code === 'size');
    const blob = s.blobName('ab'.repeat(32)), blob2 = s.blobName('ab' + 'cd'.repeat(31)), blob3 = s.blobName('01'.repeat(32));
    for (const n of [blob3, blob, blob2, `devices/${'e'.repeat(32)}.json`, `log/${'f'.repeat(32)}/2.c`, `log/${'f'.repeat(32)}/10.c`]) assert.equal(await store.putOnce(n, enc.encode(n)), 'created');
    assert.deepEqual(fs.readFileSync(path.join(dir, ...blob.split('/'))).toString(), blob, 'the oldest copy is on disk by name');
    fs.writeFileSync(path.join(dir, 'desktop.ini'), 'clutter');
    fake.requests.length = 0;
    const all = await store.list('');
    assert.ok(fake.requests.filter((r) => r.path === '/drive/v3/files').length >= 4, 'paged (pageSize 2)');
    assert.deepEqual(all, [blob3, blob, blob2, `devices/${'e'.repeat(32)}.json`, `log/${'f'.repeat(32)}/10.c`, `log/${'f'.repeat(32)}/2.c`, 'neuron-sync.json']);
    assert.deepEqual(await store.list('blobs/'), [blob3, blob, blob2]);
    assert.deepEqual(await store.list('blobs/ab/'), [blob, blob2]);
    assert.deepEqual(await store.list('blobs/', blob), [blob2]);
    assert.deepEqual(await store.list('checkpoints/'), []);
    const mailbox = `mailbox/${'a'.repeat(32)}.m`;
    await store.putOnce(mailbox, enc.encode('m')); await store.remove(mailbox); await store.remove(mailbox);
    assert.equal(await store.get(mailbox, 10), null);
    // A mailbox file written by hand (no appProperties from us) is still listed under its top.
    fs.writeFileSync(path.join(dir, 'mailbox', `${'b'.repeat(32)}.m`), 'x');
    assert.deepEqual(await store.list('mailbox/'), [`mailbox/${'b'.repeat(32)}.m`]);
    await assert.rejects(store.remove('neuron-sync.json'), /Only mailbox/);
    await assert.rejects(store.putOnce('../x', enc.encode('x')), /Invalid/);

    // Faults: Retry-After honoured and capped, 5xx retried, a truncated body retried, give-up message clean.
    sleeps.length = 0; fake.faults.push('429', '500');
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    assert.ok(sleeps[0] >= 2000, 'Retry-After: 2');
    sleeps.length = 0; fake.retryAfter = '86400'; fake.faults.push('429');
    await store.list('devices/');
    assert.ok(sleeps[0] <= 60_000, 'a day-long Retry-After is capped'); fake.retryAfter = '2';
    fake.faults.push({ kind: 'truncate', match: /alt=media/ });
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    // maxBytes holds while streaming even when the listed size is understated.
    fs.writeFileSync(path.join(dir, 'neuron-sync.json'), 'x'.repeat(5000));
    await assert.rejects(store.get('neuron-sync.json', 100), (e) => e.code === 'size');
    fs.writeFileSync(path.join(dir, 'neuron-sync.json'), 'hello');
    fake.faults.push('500', '500', '500');
    await assert.rejects(store.get('neuron-sync.json', 5), (e) => /could not be reached/.test(e.message) && clean(e));
    fake.reset();
    console.log('  ok  contract, paging, faults, maxBytes');
  }

  // Duplicate-name races: two devices create one name at once. Exactly one 'created',
  // both agree on the winner (oldest createdTime, then id), one copy is left.
  for (const tie of [false, true]) {
    for (let round = 0; round < 6; round++) {
      const dir = newDir(), a = device(dir, `a-${tie}-${round}`), b = device(dir, `b-${tie}-${round}`);
      await a.putOnce('neuron-sync.json', enc.encode('m')); await b.list('');
      const name = `devices/${String(round).repeat(32)}.json`;
      fake.hold(2); fake.tie = tie;
      const verdicts = await Promise.all([a.putOnce(name, enc.encode('from a')), b.putOnce(name, enc.encode('from b'))]);
      fake.tie = false;
      assert.deepEqual([...verdicts].sort(), ['created', 'exists'], `one winner (tie ${tie}): ${verdicts}`);
      const left = fake.copies(dir, name);
      assert.equal(left.length, 1, 'the loser deleted its copy');
      const winner = verdicts[0] === 'created' ? 'from a' : 'from b';
      assert.equal(left[0].bytes.toString(), winner);
      assert.equal(text(await a.get(name, 10)), winner); assert.equal(text(await b.get(name, 10)), winner);
    }
  }
  // Without a hold: whatever the interleaving, still one winner and agreement.
  for (let round = 0; round < 6; round++) {
    const dir = newDir(), a = device(dir, `ra-${round}`), b = device(dir, `rb-${round}`);
    await a.putOnce('neuron-sync.json', enc.encode('m'));
    const name = `devices/${'c'.repeat(31)}${round}.json`;
    const verdicts = await Promise.all([a.putOnce(name, enc.encode('A')), b.putOnce(name, enc.encode('B'))]);
    assert.equal(verdicts.filter((v) => v === 'created').length, 1, `one winner: ${verdicts}`);
    assert.equal(text(await a.get(name, 5)), text(await b.get(name, 5)));
  }
  console.log('  ok  duplicate-name races (with and without tied createdTime)');

  // A lost answer: the write landed, the retry made a second copy of ours.
  {
    const dir = newDir(), a = device(dir, 'lost-a');
    await a.putOnce('neuron-sync.json', enc.encode('m'));
    const name = `devices/${'9'.repeat(32)}.json`;
    fake.faults.push({ kind: 'drop', match: upload });
    assert.equal(await a.putOnce(name, enc.encode('mine')), 'created', 'our own lost write is ours');
    assert.equal(fake.copies(dir, name).length, 1, 'the extra copy of ours is deleted');
    assert.equal(text(await a.get(name, 10)), 'mine');
    // Another device's copy landed first, then ours (answer lost) twice: 'exists', ours all gone.
    const raced = `devices/${'8'.repeat(32)}.json`;
    fake.faults.push({ kind: 'race', match: upload }, { kind: 'drop', match: upload });
    assert.equal(await a.putOnce(raced, enc.encode('mine')), 'exists');
    assert.deepEqual(fake.copies(dir, raced).map((c) => c.bytes.toString()), ['other']);
    // The same through a resumable session (above 5 MiB): the retried PUT finds the finished session.
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 7), log = `log/${'1'.repeat(32)}/1.c`;
    fake.requests.length = 0;
    fake.faults.push({ kind: 'drop', match: /^PUT \/upload\// });
    assert.equal(await a.putOnce(log, big), 'created');
    assert.ok(fake.requests.some((r) => r.method === 'PUT'), 'resumable');
    assert.equal(fake.copies(dir, log).length, 1);
    assert.deepEqual(Buffer.from(await a.get(log, big.length)), big);
    fake.requests.length = 0;
    const edge = `log/${'1'.repeat(32)}/2.c`;
    assert.equal(await a.putOnce(edge, Buffer.alloc(5 * 1024 * 1024, 1)), 'created');
    assert.ok(fake.requests.some((r) => r.path === '/upload/drive/v3/files' && r.method === 'POST') && !fake.requests.some((r) => r.method === 'PUT'), 'multipart up to 5 MiB');
    fake.reset();
    console.log('  ok  lost answers (multipart and resumable)');
  }

  // Folder find-or-create: a race of two first writers, and duplicates left by others.
  {
    const dir = newDir(), a = device(dir, 'fa'), b = device(dir, 'fb');
    fake.hold(2); fake.tie = true;
    const verdicts = await Promise.all([a.putOnce('neuron-sync.json', enc.encode('A')), b.putOnce('neuron-sync.json', enc.encode('B'))]);
    fake.tie = false;
    assert.equal(fake.folders(dir).length, 1, 'the losing empty folder is deleted');
    assert.equal(verdicts.filter((v) => v === 'created').length, 1, `one manifest: ${verdicts}`);
    assert.equal(text(await a.get('neuron-sync.json', 5)), text(await b.get('neuron-sync.json', 5)));

    const seeded = newDir();
    const newer = fake.seedFolder(seeded, Date.UTC(2026, 5, 2)), oldest = fake.seedFolder(seeded, Date.UTC(2026, 5, 1));
    fake.seedFolder(seeded, Date.UTC(2026, 5, 1), `${oldest}~`); // same time, larger id: loses the tie
    const c = device(seeded, 'fc'), d = device(seeded, 'fd');
    assert.equal(await c.putOnce('neuron-sync.json', enc.encode('C')), 'created');
    assert.equal(text(await d.get('neuron-sync.json', 5)), 'C', 'both devices use the oldest folder');
    assert.equal(fake.folders(seeded)[0], oldest); assert.notEqual(oldest, newer);
    assert.equal(fs.readFileSync(path.join(seeded, 'neuron-sync.json')).toString(), 'C');
    fake.reset();
    console.log('  ok  folder find-or-create with duplicates');
  }

  // Join on a device that sees no folder, or a folder whose files it cannot see (drive.file).
  {
    const dir = newDir(), store = device(dir, 'join');
    const keys = () => s.generateDeviceKeys(), recovery = s.generateRecoveryKey();
    await assert.rejects(s.joinWithRecoveryKey(store, keys(), recovery, 'B'), (e) => e.message === s.DRIVE_NO_FOLDER);
    fake.seedFolder(dir, Date.UTC(2026, 0, 2));
    await assert.rejects(s.joinWithRecoveryKey(store, keys(), recovery, 'B'), (e) => e.message === s.DRIVE_HIDDEN && /drive-spike/.test(e.message));
    // Creating in that empty folder is still allowed.
    await s.createRemote(store, keys(), recovery, 'A');
    assert.equal(fake.folders(dir).length, 1);
    console.log('  ok  join hint');
  }

  // A rate-limit 403 is retried; a failing token source fails fast and never surfaces.
  {
    const dir = newDir(), store = device(dir, 'drive-secret');
    await store.putOnce('neuron-sync.json', enc.encode('hello'));
    const before = fake.requests.length;
    const broken = s.createOAuthStore(fake.store('drive-secret', dir), async () => { throw new Error('token-secret'); }, { retry });
    await assert.rejects(broken.get('neuron-sync.json', 5), (e) => e.message === s.SIGN_IN_FAILED && clean(e));
    assert.equal(fake.requests.length, before, 'no request without a token');

    // 401 -> one refresh through the OAuth core -> retry, shared by concurrent calls.
    const tokens = new s.MemoryTokenStore();
    await tokens.set({ accessToken: 'old-access', refreshToken: 'refresh-secret', tokenType: 'Bearer' });
    oauth.refreshes = 0; oauth.refreshToken = 'refresh-secret'; oauth.invalid = false;
    fake.drive('access-secret', dir); fake.requests.length = 0;
    const authed = s.createOAuthStore(fake.store('access-secret', dir), s.accessToken(oauth.provider, tokens), { retry });
    const [x, y] = await Promise.all([authed.get('neuron-sync.json', 5), authed.list('')]);
    assert.equal(text(x), 'hello'); assert.deepEqual(y, ['neuron-sync.json']);
    assert.equal(oauth.refreshes, 1, 'one refresh for two 401s');
    fake.expired.add('access-secret'); const sent = fake.requests.length;
    await assert.rejects(authed.list(''), (e) => e.message === s.SIGN_IN_FAILED && clean(e));
    assert.equal(fake.requests.length - sent, 2, 'one request, one retry after one refresh');
    fake.reset();
    console.log('  ok  401 refresh, clean errors');
  }

  // Origin overrides are for loopback test servers only; scope is drive.file, never drive.
  assert.throws(() => s.createOAuthStore({ kind: 'drive', apiOrigin: 'https://www.example.com' }, async () => 'x'), /local test server/);
  assert.deepEqual(s.driveProvider('client').scopes, ['https://www.googleapis.com/auth/drive.file']);
  assert.equal(s.olderFirst({ createdTime: 1, id: 'b' }, { createdTime: 1, id: 'a' }) > 0, true);
  assert.equal(s.olderFirst({ createdTime: 1, id: 'Z' }, { createdTime: 1, id: 'a' }) < 0, true, 'code-unit order, not locale');
  console.log('  ok  provider config and origin overrides');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  await fake.close();
  await oauth.close();
}

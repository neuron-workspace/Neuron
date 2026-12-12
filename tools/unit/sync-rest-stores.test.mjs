// OneDrive (Graph) and Dropbox stores against their fakes: the ObjectStore contract,
// paging, faults (429 with Retry-After, 500, truncated bodies, upload sessions), and
// the 401 -> one refresh -> retry path through the real OAuth core (oauth.ts).
// The engine and wiring scenarios run against both with --store=graph|dropbox.
import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { loadSync, root } from './sync-test-helpers.mjs';
import { startFakeGraph } from './helpers/fake-graph.mjs';
import { startFakeDropbox } from './helpers/fake-dropbox.mjs';
import { startFakeOAuth } from './helpers/fake-oauth.mjs';

const s = await loadSync('sync-rest');
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-rest-'));
const enc = new TextEncoder();
const text = (b) => b === null ? null : Buffer.from(b).toString();
const SECRETS = ['secret', 'old-access', 'access-secret'];
const clean = (e) => { for (const x of SECRETS) assert.ok(!String(e?.stack ?? e).includes(x), `no token in: ${e?.message}`); return true; };
let dirs = 0;
const newDir = () => { const d = path.join(tmp, `d${++dirs}`); fs.mkdirSync(d); return d; };
const sleeps = [];
const retry = { attempts: 3, backoffMs: 1, sleep: async (ms) => { sleeps.push(ms); } };

const fakes = { graph: await startFakeGraph(), dropbox: await startFakeDropbox() };
const oauth = await startFakeOAuth();
try {
  for (const [kind, fake] of Object.entries(fakes)) {
    const dir = newDir(), token = `${kind}-secret`;
    const store = s.createOAuthStore(fake.store(token, dir), async () => token, { retry });

    // Contract: fail-if-exists, limits, listing order, paging, prefixes, mailbox-only removal.
    const blob = s.blobName('ab'.repeat(32)), blob2 = s.blobName('ab' + 'cd'.repeat(31)), blob3 = s.blobName('01'.repeat(32));
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('hello')), 'created');
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('hello')), 'exists', 'same bytes again: exists');
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('other')), 'exists');
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    await assert.rejects(store.get('neuron-sync.json', 4), (e) => e.code === 'size');
    assert.equal(await store.get(`mailbox/${'a'.repeat(32)}.m`, 10), null);
    for (const n of [blob3, blob, blob2, `devices/${'e'.repeat(32)}.json`, `log/${'f'.repeat(32)}/2.c`, `log/${'f'.repeat(32)}/10.c`]) assert.equal(await store.putOnce(n, enc.encode(n)), 'created');
    fs.writeFileSync(path.join(dir, 'desktop.ini'), 'clutter'); fs.mkdirSync(path.join(dir, 'Other')); fs.writeFileSync(path.join(dir, 'Other', 'neuron-sync.json'), 'x');
    const all = await store.list('');
    assert.deepEqual(all, [...all].sort(), 'sorted like the folder store');
    assert.deepEqual(all, [blob3, blob, blob2, `devices/${'e'.repeat(32)}.json`, `log/${'f'.repeat(32)}/10.c`, `log/${'f'.repeat(32)}/2.c`, 'neuron-sync.json']);
    assert.deepEqual(await store.list('blobs/'), [blob3, blob, blob2]);
    assert.deepEqual(await store.list('blobs/ab/'), [blob, blob2]);
    assert.deepEqual(await store.list('blobs/', blob), [blob2]);
    assert.deepEqual(await store.list('checkpoints/'), [], 'a missing folder lists empty');
    const mailbox = `mailbox/${'a'.repeat(32)}.m`;
    await store.putOnce(mailbox, enc.encode('m')); await store.remove(mailbox); await store.remove(mailbox);
    assert.equal(await store.get(mailbox, 10), null);
    await assert.rejects(store.remove('neuron-sync.json'), /Only mailbox/);
    await assert.rejects(store.putOnce('../x', enc.encode('x')), /Invalid/);
    // A write that landed but whose answer was lost is ours ('created': no tamper alarm); other bytes are 'exists'.
    const lost = `devices/${'9'.repeat(32)}.json`;
    fake.faults.push('drop');
    assert.equal(await store.putOnce(lost, enc.encode('mine')), 'created');
    assert.equal(text(await store.get(lost, 10)), 'mine');
    fake.faults.push('500');
    assert.equal(await store.putOnce(lost, enc.encode('theirs')), 'exists');

    // Faults: Retry-After honoured and capped, 5xx retried, a truncated body retried, give-up message clean.
    sleeps.length = 0; fake.faults.push('429', '500');
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    assert.ok(sleeps[0] >= 2000, 'Retry-After: 2');
    sleeps.length = 0; fake.retryAfter = '86400'; fake.faults.push('429');
    await store.list('devices/');
    assert.ok(sleeps[0] <= 60_000, 'a day-long Retry-After is capped'); fake.retryAfter = '2';
    fake.faults.push('truncate');
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'hello');
    fake.faults.push('500', '500', '500');
    await assert.rejects(store.get('neuron-sync.json', 5), (e) => /could not be reached/.test(e.message) && clean(e));
    fake.faults.length = 0;

    // A failing token source fails fast (no retry loop) and its message never surfaces.
    const before = fake.requests.length;
    const broken = s.createOAuthStore(fake.store(token, dir), async () => { throw new Error('token-secret'); }, { retry });
    await assert.rejects(broken.get('neuron-sync.json', 5), (e) => e.message === s.SIGN_IN_FAILED && clean(e));
    assert.equal(fake.requests.length, before, 'no request without a token');

    // 401 -> one refresh through the OAuth core -> retry, shared by concurrent calls.
    const tokens = new s.MemoryTokenStore();
    await tokens.set({ accessToken: 'old-access', refreshToken: 'refresh-secret', tokenType: 'Bearer' });
    oauth.refreshes = 0; oauth.refreshToken = 'refresh-secret'; oauth.invalid = false;
    fake.drive('access-secret', dir); fake.requests.length = 0;
    const authed = s.createOAuthStore(fake.store('access-secret', dir), s.accessToken(oauth.provider, tokens), { retry });
    const [x, y] = await Promise.all([authed.get('neuron-sync.json', 5), authed.list('devices/')]);
    assert.equal(text(x), 'hello'); assert.equal(y.length, 2);
    assert.equal(oauth.refreshes, 1, 'one refresh for two 401s');
    assert.equal((await tokens.get()).refreshToken, 'rotated-secret', 'the rotated refresh token is stored');
    assert.deepEqual([...new Set(fake.requests.filter((r) => r.authorization).map((r) => r.authorization))], ['Bearer old-access', 'Bearer access-secret']);
    // Still 401 after the refresh: a sign-in failure, not a loop.
    fake.expired.add('access-secret'); const sent = fake.requests.length;
    await assert.rejects(authed.get('neuron-sync.json', 5), (e) => e.message === s.SIGN_IN_FAILED && clean(e));
    assert.equal(fake.requests.length - sent, 2, 'one request, one retry after one refresh');
    assert.equal(oauth.refreshes, 2);
    // invalid_grant: no retry loop either.
    oauth.invalid = true;
    await assert.rejects(authed.list(''), (e) => e.message === s.SIGN_IN_FAILED && clean(e));
    fake.reset();
    console.log(`  ok  ${kind}: contract, paging, faults, 401 refresh`);
  }

  // Graph upload sessions above 4 MiB: created, exists, a race lost at the last fragment, a bad upload URL.
  const graph = fakes.graph, dir = newDir();
  const store = s.createOAuthStore(graph.store('graph-big', dir), async () => 'graph-big', { retry });
  const large = Buffer.alloc(4 * 1024 * 1024 + 1, 42), name = `log/${'1'.repeat(32)}/1.c`;
  assert.equal(await store.putOnce(name, large), 'created');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'log', '1'.repeat(32), '1.c')), large);
  assert.equal(graph.requests.filter((r) => r.path.startsWith('/session/')).length, 2, 'two fragments');
  assert.ok(graph.requests.filter((r) => r.path.startsWith('/session/')).every((r) => !r.authorization), 'no bearer token to the upload URL');
  assert.equal(await store.putOnce(name, large), 'exists');
  graph.faults.push({ kind: 'drop', match: /^PUT \/session\/\S+ bytes \d+-4194304\/4194305$/ });
  assert.equal(await store.putOnce(`log/${'1'.repeat(32)}/4.c`, large), 'created', 'a lost answer to the last fragment is ours');
  assert.equal(graph.faults.length, 0);
  graph.faults.push('race');
  assert.equal(await store.putOnce(`log/${'1'.repeat(32)}/2.c`, large), 'exists', 'another writer won during the session');
  graph.faults.push('bad-url');
  await assert.rejects(store.putOnce(`log/${'1'.repeat(32)}/3.c`, large), (e) => !String(e.stack).includes('token-secret'));
  console.log('  ok  graph: upload sessions');

  // Origin overrides are for loopback test servers only: the bearer token never goes elsewhere.
  for (const apiOrigin of ['https://graph.example.com', 'http://10.0.0.1', 'http://127.0.0.1/path']) {
    assert.throws(() => s.createOAuthStore({ kind: 'graph', apiOrigin }, async () => 'x'), /local test server|endpoint/);
  }
  assert.ok(s.graphProvider('client').scopes.includes('Files.ReadWrite.AppFolder'));
  assert.equal(s.dropboxProvider('client').extraAuthParams.token_access_type, 'offline');
  console.log('  ok  provider configs and origin overrides');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const fake of Object.values(fakes)) await fake.close();
  await oauth.close();
}

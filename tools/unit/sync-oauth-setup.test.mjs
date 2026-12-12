// Sync Phase 3 (P3c): OneDrive / Dropbox / Neuron Server setup from main. The
// location checks (nothing defaulted, old configs still load), the keychain-wrapped
// OAuth tokens sharing credentials.json with the S3 keys, sign-in (https only, plain
// refusals), sign-out (revoked and forgotten), and the gate: a planted token appears
// in no reply, status, output or file; a 401 refreshes it once.
// Run: node tools/unit/sync-oauth-setup.test.mjs
import './helpers/fixed-node.mjs';
import { build } from 'esbuild';
import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { root, trackChildProcesses, removeSyncScratch } from './sync-test-helpers.mjs';
import { startFakeOAuth } from './helpers/fake-oauth.mjs';
import { startFakeGraph } from './helpers/fake-graph.mjs';

const scratchPrefix = '.sync-oauth-setup-';
const scratch = fs.mkdtempSync(join(root, 'tools', scratchPrefix));
const bundle = async (contents, file) => {
  const out = join(scratch, file);
  await build({ stdin: { contents, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent' });
  return out;
};
const workerFile = await bundle(`import './src/main/sync/worker';`, 'worker.cjs');
const m = createRequire(import.meta.url)(await bundle(
  ['sync/host', 'sync/workspace-io', 'sync/store-setup', 'sync/s3-setup', 'journal', 'save-file'].map((p) => `export * from './src/main/${p}';`).join('\n'), 'm.cjs'));
const oauth = await startFakeOAuth();
const graph = await startFakeGraph();
const SENTINEL = `NEURON-SENTINEL-${randomBytes(12).toString('hex')}`;
const CLIENT = '11111111-2222-3333-4444-555555555555';
const codec = (available = true) => ({
  available,
  encrypt: (v) => Buffer.from(Buffer.from(v).map((b) => b ^ 0x5a)),
  decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
});
const overrides = { tokenUrl: oauth.provider.tokenUrl, revokeUrl: oauth.provider.revokeUrl };
const graphConfig = (clientId = CLIENT) => ({ kind: 'graph', clientId });
const request = (url) => new Promise((resolve, reject) => {
  http.get(url, { agent: false }, (res) => { let text = ''; res.on('data', (c) => text += c); res.on('end', () => resolve({ status: res.statusCode, text })); }).on('error', reject);
});
/** The system browser: the provider sends it back to Neuron with a code (or with an error). */
const opened = [];
const browser = (query = 'code=code-secret') => async (url) => {
  opened.push(url);
  const p = oauth.capture(url);
  await request(`${p.get('redirect_uri')}?state=${p.get('state')}&${query}`);
};
const noSecrets = (text) => { for (const s of ['code-secret', 'refresh-secret', 'access-secret', 'rotated-secret', SENTINEL]) assert.ok(!String(text).includes(s), `no ${s} in: ${text}`); };
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}`); throw error; }
}

const seen = [];
const children = trackChildProcesses();
const hosts = [];
function spawnWorker() {
  const child = fork(workerFile, [], { env: { ...process.env, NEURON_SYNC_WORKER: '1' }, serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.add(child);
  child.stdout.on('data', (d) => seen.push(String(d)));
  child.stderr.on('data', (d) => seen.push(String(d)));
  return {
    port: { postMessage: (msg) => child.send(msg), onMessage: (f) => child.on('message', (msg) => { seen.push(JSON.stringify(msg, (_k, v) => v instanceof Uint8Array || v?.type === 'Buffer' ? '[bytes]' : v)); f(msg); }) },
    kill: () => child.kill(),
    onExit: (f) => child.on('exit', f),
  };
}
const treeText = (dir) => fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }))
  .map((p) => join(dir, p)).filter((p) => fs.statSync(p).isFile()).map((p) => fs.readFileSync(p).toString('latin1')).join('\n') : '';

try {
  await test('store locations: checked in main, nothing defaulted, origins never from a page, old configs still load', () => {
    assert.deepEqual(m.parseOAuthTarget({ kind: 'graph', clientId: ` ${CLIENT} ` }), graphConfig());
    assert.deepEqual(m.parseOAuthTarget({ kind: 'dropbox', clientId: 'abc123def456' }), { kind: 'dropbox', clientId: 'abc123def456' });
    for (const [bad, message] of [
      [{ kind: 'graph', clientId: '' }, /OneDrive app's client ID/], [{ kind: 'graph', clientId: 'not-a-guid' }, /OneDrive app's client ID/],
      [{ kind: 'dropbox', clientId: 'a b' }, /Dropbox app's App key/], [{ kind: 'graph' }, /client ID/],
      [{ kind: 'graph', clientId: CLIENT, apiOrigin: 'http://127.0.0.1:1' }, /Not an OAuth store/], [{ kind: 'box', clientId: CLIENT }, /Not an OAuth store/], [null, /Not an OAuth store/],
    ]) assert.throws(() => m.parseOAuthTarget(bad), message, JSON.stringify(bad));
    assert.throws(() => m.parseOAuthTarget({ ...graphConfig(), apiOrigin: 'https://graph.example.com' }, true), /local test server/);
    assert.deepEqual(m.parseNeuronTarget({ kind: 'neuron', endpoint: 'https://notes.example.com/', spkiPin: '' }), { kind: 'neuron', endpoint: 'https://notes.example.com' });
    assert.equal(m.parseNeuronTarget({ kind: 'neuron', endpoint: 'http://127.0.0.1:8443' }).endpoint, 'http://127.0.0.1:8443');
    for (const [bad, message] of [
      [{ kind: 'neuron', endpoint: 'http://notes.example.com' }, /must use https/], [{ kind: 'neuron', endpoint: 'https://notes.example.com/x' }, /plain origin/],
      [{ kind: 'neuron', endpoint: 'nope' }, /Enter the Neuron server address/], [{ kind: 'neuron', endpoint: 'https://a.example', spkiPin: 'pin' }, /certificate pin/],
      [{ kind: 'neuron', endpoint: 'https://a.example', token: 'x' }, /Not a Neuron Server/],
    ]) assert.throws(() => m.parseNeuronTarget(bad), message, JSON.stringify(bad));
    assert.deepEqual(m.parseStoreTarget(graphConfig(), { apiOrigin: graph.origin }), { ...graphConfig(), apiOrigin: graph.origin });
    assert.throws(() => m.parseStoreTarget({ kind: 'folder', path: '/x' }), /Not a sync store/);
    assert.throws(() => m.parseOAuthOverrides(JSON.stringify({ tokenUrl: 'https://login.example.com/token' })), /local test server/);
    assert.throws(() => m.parseOAuthOverrides(JSON.stringify({ authUrl: 'http://127.0.0.1:1/a' })), /Invalid OAuth test override/);
    const s3 = { kind: 's3', endpoint: 'https://s3.eu-west-2.amazonaws.com', region: 'eu-west-2', bucket: 'notes' };
    for (const [saved, store] of [
      ['C:/sync', 'C:/sync'], [{ kind: 'folder', path: '/sync' }, '/sync'], [s3, s3], [graphConfig(), graphConfig()],
      [{ ...graphConfig(), apiOrigin: graph.origin }, { ...graphConfig(), apiOrigin: graph.origin }],
      [{ kind: 'neuron', endpoint: 'https://notes.example.com' }, { kind: 'neuron', endpoint: 'https://notes.example.com' }],
      [{ ...graphConfig(), apiOrigin: 'https://evil.example' }, null], [{ kind: 'ftp' }, null], [{ kind: 'folder' }, null], [7, null],
    ]) assert.deepEqual(m.storeOf(saved), store, JSON.stringify(saved));
    assert.equal(m.describeStore(graphConfig()), 'OneDrive (app folder)');
    assert.equal(m.describeStore({ kind: 'neuron', endpoint: 'https://notes.example.com' }), 'Neuron Server · notes.example.com');
  });

  await test('tokens: keychain-wrapped beside the S3 keys (neither wipes the other), refused without a keychain, bound to their store', async () => {
    const ud = join(scratch, 'shared');
    const keys = new m.S3CredentialStore(ud, codec());
    const tokens = m.tokenStoreFor(ud, codec(), 'ws', graphConfig());
    keys.save('ws', { accessKeyId: 'AKIAONE', secretAccessKey: SENTINEL });
    await tokens.set({ accessToken: SENTINEL, refreshToken: SENTINEL, tokenType: 'Bearer' });
    keys.save('ws2', { accessKeyId: 'AKIATWO', secretAccessKey: 's' });
    keys.bind('ws2', { kind: 's3', endpoint: 'https://s3.example.test', bucket: 'b' });
    keys.clear('ws');
    assert.equal((await tokens.get()).accessToken, SENTINEL, 'S3 writes keep the OAuth section');
    assert.deepEqual(m.OAuthTokens.signedIn(ud, 'ws'), graphConfig());
    assert.equal(m.OAuthTokens.signedIn(ud, 'ws2'), null);
    assert.ok(!fs.readFileSync(join(ud, 'sync', 'credentials.json'), 'utf8').includes(SENTINEL), 'ciphertext only');
    assert.equal(await m.tokenStoreFor(ud, codec(), 'ws', graphConfig('99999999-2222-3333-4444-555555555555')).get(), null, 'another client id gets nothing');
    assert.equal(await m.oauthAccess(ud, codec(), 'ws', { ...graphConfig(), apiOrigin: graph.origin }), null, 'another origin gets nothing');
    assert.equal(await m.oauthAccess(ud, codec(), 'ws', { kind: 'dropbox', clientId: CLIENT }), null);
    assert.equal((await m.oauthAccess(ud, codec(), 'ws', graphConfig())).accessToken, SENTINEL);
    await assert.rejects(new m.OAuthTokens(ud, codec(false), 'ws3', graphConfig()).set({ accessToken: 'a', tokenType: 'Bearer' }), /keychain/i);
    await assert.rejects(new m.OAuthTokens(ud, codec(false), 'ws', graphConfig()).get(), /keychain/i);
    await tokens.delete();
    assert.equal(m.OAuthTokens.signedIn(ud, 'ws'), null);
    assert.equal(keys.has('ws2'), true, 'and OAuth writes keep the S3 entries');
    assert.equal(keys.forStore('ws2', { kind: 's3', endpoint: 'https://s3.example.test', bucket: 'b' }, true).accessKeyId, 'AKIATWO');
  });

  await test('sign-in: https only, refused without a keychain before any browser opens; a good one keeps the tokens', async () => {
    const ud = join(scratch, 'signin');
    const store = m.tokenStoreFor(ud, codec(), 'ws', graphConfig());
    const before = opened.length;
    await assert.rejects(m.signIn({ ...m.providerFor(graphConfig(), overrides), authUrl: 'http://127.0.0.1:9/authorize' }, store, browser()), /https/);
    await assert.rejects(m.signIn(m.providerFor(graphConfig(), overrides), new m.OAuthTokens(ud, codec(false), 'ws', graphConfig()), browser()), /keychain/i);
    assert.equal(opened.length, before, 'no browser opened');
    assert.throws(() => m.providerFor({ kind: 'graph' }), /client ID/, 'never a default client id');
    await m.signIn(m.providerFor(graphConfig(), overrides), store, browser());
    const url = new URL(opened.at(-1));
    assert.equal(url.origin, 'https://login.microsoftonline.com');
    assert.equal(url.searchParams.get('client_id'), CLIENT);
    assert.deepEqual(m.OAuthTokens.signedIn(ud, 'ws'), graphConfig());
    assert.equal((await store.get()).accessToken, 'access-secret');
    noSecrets(fs.readFileSync(join(ud, 'sync', 'credentials.json'), 'utf8'));
  });

  await test('a wrong client id, or a sign-in refused in the browser, is a plain error with no secret in it', async () => {
    const ud = join(scratch, 'wrong');
    const other = graphConfig('99999999-2222-3333-4444-555555555555');
    oauth.clientId = CLIENT;
    try {
      const refused = await m.signIn(m.providerFor(other, overrides), m.tokenStoreFor(ud, codec(), 'ws', other), browser()).then(() => null, (e) => e);
      assert.match(refused.message, /^OneDrive refused the sign-in\. Check that the client ID is your app's own, then try again\.$/);
      const cancelled = await m.signIn(m.providerFor(other, overrides), m.tokenStoreFor(ud, codec(), 'ws', other), browser('error=unauthorized_client')).then(() => null, (e) => e);
      assert.match(cancelled.message, /did not complete the sign-in.*client ID/);
      noSecrets(refused.message + cancelled.message);
      assert.equal(m.OAuthTokens.signedIn(ud, 'ws'), null, 'nothing saved');
    } finally { oauth.clientId = undefined; }
  });

  await test('sign-out revokes and forgets the tokens; a failed revocation still forgets them', async () => {
    const ud = join(scratch, 'signout');
    oauth.revoked = false;
    await m.signIn(m.providerFor(graphConfig(), overrides), m.tokenStoreFor(ud, codec(), 'ws', graphConfig()), browser());
    assert.equal(await m.signOut(ud, codec(), 'ws', overrides), true);
    assert.equal(oauth.revoked, true, 'the provider was told');
    assert.equal(m.OAuthTokens.signedIn(ud, 'ws'), null);
    await m.signIn(m.providerFor(graphConfig(), overrides), m.tokenStoreFor(ud, codec(), 'ws', graphConfig()), browser());
    // The token endpoint refuses a revocation request: the provider could not be told.
    assert.equal(await m.signOut(ud, codec(), 'ws', { ...overrides, revokeUrl: oauth.provider.tokenUrl }), false);
    assert.equal(m.OAuthTokens.signedIn(ud, 'ws'), null, 'forgotten here anyway');
    noSecrets(treeText(ud));
  });

  await test('OneDrive and Neuron Server stores poll on the cost-aware burst schedule, as S3 does', () => {
    const h = new m.SyncHost({ spawn: () => assert.fail('no worker'), io: {}, userData: scratch, codec: codec(), readIgnore: async () => '' });
    for (const store of [{ kind: 'graph', config: graphConfig() }, { kind: 'dropbox', config: {} }, { kind: 'neuron', config: {} }]) { h.openArgs = { store }; assert.equal(h.remote(), true, store.kind); }
    h.openArgs = { store: join(scratch, 'folder') };
    assert.equal(h.remote(), false);
  });

  await test('gate: a planted token appears in no reply, status, output or file; a 401 refreshes it once', async () => {
    const dir = join(scratch, 'gate');
    const ws = join(dir, 'workspace'), ud = join(dir, 'userData'), drive = join(dir, 'drive');
    for (const d of [ws, ud]) fs.mkdirSync(d, { recursive: true });
    const journal = new m.WriteJournal(ud);
    const io = m.createWorkspaceIO({ root: ws, journal, queue: m.createSaveQueue(), trash: async (f) => fs.rmSync(f) });
    const config = { ...graphConfig(), apiOrigin: graph.origin };
    await m.tokenStoreFor(ud, codec(), 'gate', config).set({ accessToken: SENTINEL, refreshToken: `${SENTINEL}-refresh`, tokenType: 'Bearer' });
    const access = (staleRef) => m.oauthAccess(ud, codec(), 'gate', config, staleRef, overrides);
    const first = await access();
    oauth.refreshToken = `${SENTINEL}-refresh`;
    oauth.accessToken = `${SENTINEL}-2`;
    graph.drive(SENTINEL, drive);
    const statuses = [], errors = [], refusedRefs = [];
    const host = () => {
      const sync = new m.SyncHost({
        spawn: spawnWorker, io, userData: ud, codec: codec(), readIgnore: async () => '', onStatus: (s) => statuses.push(JSON.stringify(s)),
        oauthToken: (c, staleRef) => {
          if (staleRef !== undefined) refusedRefs.push(staleRef);
          return m.oauthAccess(ud, codec(), 'gate', c, staleRef, overrides);
        },
      });
      hosts.push(sync);
      return sync;
    };
    const tester = host();
    await tester.probe(config);
    const unbound = await tester.probe({ ...config, clientId: '99999999-2222-3333-4444-555555555555' }).then(() => null, (e) => e);
    assert.match(unbound.message, /Sign in/);
    errors.push(unbound.message);
    tester.stop();

    const h = host();
    const made = await h.create(config, 'Gate device');
    fs.writeFileSync(join(ws, 'note.md'), '# planted note\n');
    await h.start(made.config);
    let status = await h.pass();
    assert.equal(status.state, 'idle', status.reason);
    assert.ok(fs.readdirSync(join(drive, 'log'), { recursive: true }).length > 1, 'commits reached the drive');
    // The token expires: one refresh, then the pass goes on with the new one.
    const refreshes = oauth.refreshes;
    graph.expired.add(SENTINEL);
    graph.drive(`${SENTINEL}-2`, drive);
    fs.writeFileSync(join(ws, 'second.md'), '# second note\n');
    status = await h.pass();
    assert.equal(status.state, 'idle', status.reason);
    assert.equal(oauth.refreshes, refreshes + 1, 'refreshed once');
    assert.equal((await m.tokenStoreFor(ud, codec(), 'gate', config).get()).accessToken, `${SENTINEL}-2`);
    assert.ok(refusedRefs.length > 0 && refusedRefs.every(ref => ref === first.ref), 'the worker returns the opaque ref on a 401');
    const current = await access();
    assert.notEqual(current.ref, first.ref);
    assert.deepEqual(await access(first.ref), current, 'a delayed 401 gets the current token');
    assert.equal(oauth.refreshes, refreshes + 1, 'the old ref does not refresh again');
    h.stop();

    const everything = [seen.join('\n'), statuses.join('\n'), errors.join('\n'), treeText(ud), treeText(drive), JSON.stringify(made),
      JSON.stringify(m.OAuthTokens.signedIn(ud, 'gate'))].join('\n');
    assert.ok(seen.length > 0 && statuses.length > 0, 'something was captured');
    assert.ok(!everything.includes(SENTINEL), 'the token appears nowhere');
  });

  console.log(`sync-oauth-setup: ${passed} checks passed`);
} finally {
  for (const host of hosts) host.stop();
  await children.close();
  await oauth.close();
  await graph.close();
  await removeSyncScratch(scratch, scratchPrefix);
}

// Sync Phase 5 (P5a): the client store (src/main/sync/neuron-server-store.ts)
// against the real Neuron Server in process on loopback, and against a hostile
// fake for answers the real one never gives. The full engine and wiring scenario
// sets run through `sync-engine.test.mjs --store=server` and
// `sync-wiring.test.mjs --store=server`; this file covers what only it has.
// Run: node tools/unit/sync-server-client.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { loadSync, root } from './sync-test-helpers.mjs';
import { startTestServer } from './helpers/neuron-server.mjs';
import { deriveDeviceId } from '../../server/lib/auth.mjs';

const s = await loadSync('sync-server-client');
const enc = new TextEncoder();
const text = (b) => b === null ? null : new TextDecoder().decode(b);
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-server-client-'));
const servers = [];
let passed = 0, serial = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}`); throw e; }
}
const fast = { retry: { backoffMs: 1, attemptMs: 3000 } };
async function server(options = {}) {
  const dir = path.join(tmp, String(++serial));
  const running = await startTestServer({ dataDir: path.join(dir, 'data'), ...options });
  servers.push(running);
  return { ...running, dir, objects: path.join(dir, 'data', 'objects') };
}
async function enrolled(srv, options = fast) {
  const device = s.generateDeviceKeys();
  assert.equal(await s.enrollNeuronServer({ endpoint: srv.origin }, srv.token(), device, options), 'enrolled');
  return { device, store: s.createNeuronServerStore({ endpoint: srv.origin }, s.deviceSigner(device), options) };
}

try {
  await test('the server derives device ids exactly as the app does (BLAKE2b-256, first 16 bytes)', () => {
    for (let i = 0; i < 16; i++) {
      const d = s.generateDeviceKeys();
      assert.equal(deriveDeviceId(Buffer.from(d.signPublicKey)), d.deviceId);
    }
  });

  await test('enrolment: once with a token; a used, wrong or malformed token is refused', async () => {
    const srv = await server();
    const device = s.generateDeviceKeys(), endpoint = { endpoint: srv.origin };
    const token = srv.token();
    assert.equal(await s.enrollNeuronServer(endpoint, token, device, fast), 'enrolled');
    assert.equal(await s.enrollNeuronServer(endpoint, srv.token(), device, fast), 'already');
    await assert.rejects(s.enrollNeuronServer(endpoint, token, s.generateDeviceKeys(), fast), (e) => e.code === 'state' && /wrong, used or expired/.test(e.message));
    await assert.rejects(s.enrollNeuronServer(endpoint, 'nope', device, fast), (e) => e.code === 'state');
    const stranger = s.createNeuronServerStore(endpoint, s.deviceSigner(s.generateDeviceKeys()), fast);
    await assert.rejects(stranger.list(''), (e) => e.status === 401 && /not enrolled/.test(e.message));
  });

  await test('store: create-only, bounded reads, paged listings, mailbox removal', async () => {
    const srv = await server({ pageSize: 2 });
    const { store } = await enrolled(srv);
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('first')), 'created');
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('second')), 'exists');
    assert.equal(text(await store.get('neuron-sync.json', 5)), 'first');
    await assert.rejects(store.get('neuron-sync.json', 4), (e) => e.code === 'size');
    assert.equal(await store.get(`devices/${'a'.repeat(32)}.json`, 0), null);
    const boxes = ['1', '2', '3', '4', '5'].map((c) => `mailbox/${c.repeat(32)}.m`);
    for (const name of boxes) await store.putOnce(name, enc.encode(name));
    assert.deepEqual(await store.list('mailbox/'), boxes, 'three pages followed');
    assert.deepEqual(await store.list('mailbox/', boxes[1]), boxes.slice(2));
    assert.deepEqual(await store.list(''), [...boxes, 'neuron-sync.json']);
    await store.remove(boxes[0]); await store.remove(boxes[0]);
    assert.equal(await store.get(boxes[0], 100), null);
    await assert.rejects(store.remove('neuron-sync.json'), /Only mailbox/);
    await assert.rejects(store.putOnce('../x', enc.encode('x')), /Invalid/);
  });

  await test('a large refused upload gets its reason (413, 401) once, not a reset retried', async () => {
    const srv = await server({ quotaBytes: 512 * 1024 });
    const { device, store } = await enrolled(srv);
    const big = new Uint8Array(1024 * 1024).fill(7);
    let attempts = 0;
    const counted = s.createNeuronServerStore({ endpoint: srv.origin }, { deviceId: device.deviceId, sign: (m) => { attempts++; return s.deviceSigner(device).sign(m); } }, fast);
    await assert.rejects(counted.putOnce(`blobs/aa/${'a'.repeat(64)}`, big), (e) => e.status === 413 && /quota/.test(e.message));
    assert.equal(attempts, 1, 'not retried');
    const late = s.createNeuronServerStore({ endpoint: srv.origin }, { deviceId: device.deviceId, sign: () => new Uint8Array(64) }, fast);
    await assert.rejects(late.putOnce(`blobs/bb/${'b'.repeat(64)}`, big.subarray(0, 300 * 1024)), (e) => e.status === 401);
    assert.equal(await store.putOnce('neuron-sync.json', enc.encode('still fine')), 'created');
  });

  await test('network rules: plain http only to loopback, and the answer is pinned', async () => {
    const signer = s.deviceSigner(s.generateDeviceKeys());
    assert.throws(() => s.createNeuronServerStore({ endpoint: 'http://10.0.0.5:8787' }, signer), (e) => e.message === s.HTTPS_ONLY);
    const remote = s.createNeuronServerStore({ endpoint: 'http://neuron.example.test:8787' }, signer, { ...fast, resolve: async () => [{ address: '203.0.113.9', family: 4 }] });
    await assert.rejects(remote.list(''), (e) => e.message === s.HTTPS_ONLY);
    assert.throws(() => s.createNeuronServerStore({ endpoint: 'https://x/path' }, signer), (e) => e instanceof s.SyncError);
    assert.throws(() => s.createNeuronServerStore({ endpoint: 'https://x' }, { deviceId: 'nope', sign: () => new Uint8Array() }), /device identity/);
  });

  await test('a hostile server: bad listings, oversized or trickled bodies, 5xx retried then given up', async () => {
    let mode = '', hits = 0;
    const fake = http.createServer((req, res) => {
      hits++;
      if (mode === 'listing') return res.end(JSON.stringify({ names: ['../escape'], next: null }));
      if (mode === 'unsorted') return res.end(JSON.stringify({ names: ['neuron-sync.json', `devices/${'a'.repeat(32)}.json`], next: null }));
      if (mode === 'paging') return res.end(JSON.stringify({ names: ['neuron-sync.json'], next: 'elsewhere' }));
      if (mode === 'declared') { res.writeHead(200, { 'content-length': 1 << 30 }); return res.write('x'); }
      if (mode === 'chunked') { res.writeHead(200); res.write('x'.repeat(64)); return res.end('x'.repeat(64)); }
      if (mode === 'flaky' && hits < 3) { res.writeHead(503); return res.end(); }
      if (mode === 'down') { res.writeHead(500); return res.end(); }
      res.writeHead(200); res.end(JSON.stringify({ names: [], next: null }));
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    try {
      const store = s.createNeuronServerStore({ endpoint: `http://127.0.0.1:${fake.address().port}` }, s.deviceSigner(s.generateDeviceKeys()), fast);
      for (const m of ['listing', 'unsorted', 'paging']) { mode = m; await assert.rejects(store.list(''), /invalid/, m); }
      for (const m of ['declared', 'chunked']) { mode = m; await assert.rejects(store.get('neuron-sync.json', 100), (e) => e.code === 'size', m); }
      mode = 'flaky'; hits = 0; assert.deepEqual(await store.list(''), []); assert.equal(hits, 3, 'retried twice');
      mode = 'down'; hits = 0; await assert.rejects(store.list(''), (e) => e.status === 500); assert.equal(hits, 4, 'bounded attempts');
    } finally { await new Promise((r) => fake.close(r)); }
  });

  await test('append-only server: sync and pairing work; only mailbox cleanup is skipped', async () => {
    const srv = await server({ appendOnly: true });
    const owner = await enrolled(srv), store = owner.store;
    const recoveryKey = s.generateRecoveryKey();
    const credentials = await s.createRemote(store, owner.device, recoveryKey, 'Laptop');
    const files = new Map();
    const workspace = {
      list: async () => [...files].map(([p, b]) => ({ path: p, size: b.length, mtimeMs: 1 })),
      read: async (p) => files.get(p) ?? null,
      write: async (p, b) => { files.set(p, b.slice()); return { path: p, conflict: false }; },
      remove: async (p) => { files.delete(p); return { success: true }; },
    };
    files.set('note.md', enc.encode('append only'));
    const engine = new s.SyncEngine({ ...credentials, store, device: owner.device, workspace, state: new s.StateStore(path.join(srv.dir, 'state')) });
    assert.equal((await engine.syncOnce()).status, 'synced');
    const fresh = await enrolled(srv), hex = (n) => s.toHex(s.sodium().randombytes_buf(n));
    const sid = hex(16), nNew = hex(32), nOld = hex(32);
    await s.newDeviceHello(fresh.store, fresh.device, 'Tablet', sid, nNew);
    await s.existingDeviceAccept(store, owner.device, sid, nOld);
    const onNew = await s.newDeviceStep(fresh.store, fresh.device, sid, nNew, false);
    assert.equal(onNew.code, (await s.existingDeviceStep(store, owner.device, sid, nOld)).code);
    await s.existingDeviceApprove(store, owner.device, credentials, sid, nOld, (op) => engine.publishDeviceOps([op]));
    assert.equal((await s.newDeviceStep(fresh.store, fresh.device, sid, nNew, true)).state, 'added');
    assert.equal((await store.list('mailbox/')).length, 4, 'hello, nonce, reveal and done stay behind');
    assert.deepEqual(await s.pairRequests(store), [], 'a finished session is not offered again');
  });

  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (openssl.status === 0 && typeof tls.setDefaultCACertificates === 'function') await test('TLS: https with the SPKI pin; a wrong pin is refused', async () => {
    const cert = path.join(tmp, 'cert.pem'), key = path.join(tmp, 'key.pem');
    // Windows builds of openssl look for a config at a build-time path; give it a minimal one.
    const conf = path.join(tmp, 'openssl.cnf');
    fs.writeFileSync(conf, '[req]\ndistinguished_name = dn\n[dn]\n');
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { encoding: 'utf8', env: { ...process.env, OPENSSL_CONF: conf } });
    assert.equal(made.status, 0, made.stderr);
    const pem = fs.readFileSync(cert, 'utf8');
    const original = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...original, pem]);
    try {
      const srv = await server({ cert, key });
      assert.match(srv.origin, /^https:/);
      const pin = s.spkiPin(new (await import('node:crypto')).X509Certificate(pem).raw);
      const { store } = await enrolled(srv, { ...fast, spkiPin: pin });
      assert.equal(await store.putOnce('neuron-sync.json', enc.encode('tls')), 'created');
      const wrong = s.createNeuronServerStore({ endpoint: srv.origin, spkiPin: 'A'.repeat(43) + '=' }, s.deviceSigner(s.generateDeviceKeys()), fast);
      await assert.rejects(wrong.list(''), /pinned key/);
    } finally { tls.setDefaultCACertificates(original); }
  });
  else console.log('  skip TLS (no openssl on PATH, or Node without tls.setDefaultCACertificates)');
} finally {
  for (const srv of servers) await srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`sync-server-client: ${passed} checks passed`);

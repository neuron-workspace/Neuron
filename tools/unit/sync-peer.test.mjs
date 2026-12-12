// P4a peer-to-peer sync: two engines, two replica folders, real peer listeners on
// loopback over TLS with pinned self-signed certificates (made with openssl).
import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadSync, root } from './sync-test-helpers.mjs';
import { startPeerListener } from '../../server/lib/peer.mjs';

const s = await loadSync('sync-peer', ['peer-replica', 'store-setup']);
const enc = new TextEncoder(), text = (b) => b === null ? null : new TextDecoder().decode(b);
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-peer-'));
const closers = [];
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`ok ${name}`); }

class Workspace {
  files = new Map(); tick = 1;
  edit(p, value) { this.files.set(p, { bytes: enc.encode(value), mtimeMs: ++this.tick }); }
  async list() { return [...this.files].map(([p, f]) => ({ path: p, size: f.bytes.length, mtimeMs: f.mtimeMs })); }
  async read(p, max) { const b = this.files.get(p)?.bytes; if (b && b.length > max) throw new Error('read cap'); return b?.slice() ?? null; }
  async write(p, b) { this.files.set(p, { bytes: b.slice(), mtimeMs: ++this.tick }); return { path: p, conflict: false }; }
  async remove(p) { this.files.delete(p); return { success: true }; }
  get(p) { return text(this.files.get(p)?.bytes ?? null); }
}

const OPENSSL = [process.env.OPENSSL, 'openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'].filter(Boolean)
  .find((bin) => spawnSync(bin, ['version'], { encoding: 'utf8' }).status === 0);
/** A self-signed P-256 certificate for 127.0.0.1 and its SPKI pin. Test-only, made fresh each run. */
function certificate(name) {
  const cert = path.join(tmp, `${name}.cert.pem`), key = path.join(tmp, `${name}.key.pem`), conf = path.join(tmp, 'openssl.cnf');
  fs.writeFileSync(conf, '[req]\ndistinguished_name = dn\n[dn]\n');
  const made = spawnSync(OPENSSL, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', `/CN=peer-${name}`, '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8', env: { ...process.env, OPENSSL_CONF: conf } });
  assert.equal(made.status, 0, made.stderr);
  const pem = { cert: fs.readFileSync(cert, 'utf8'), key: fs.readFileSync(key, 'utf8') };
  return { ...pem, pin: s.spkiPin(new X509Certificate(pem.cert).raw) };
}

try {
  if (!OPENSSL) throw new Error('sync-peer needs openssl (PATH, or set OPENSSL) to make the test certificates');
  const recoveryKey = s.generateRecoveryKey();
  // A creates the workspace in its replica; B joins against that folder, then B's replica is seeded
  // from it (pairing goes through mailbox/, which peers never copy: a new device meets the group elsewhere).
  const node = (name) => {
    const replica = path.join(tmp, `replica-${name}`); fs.mkdirSync(replica);
    return { name, replica, store: new s.FolderStore(replica), device: s.generateDeviceKeys(), workspace: new Workspace(), tls: certificate(name) };
  };
  const A = node('a'), B = node('b');
  const open = (d, credentials) => {
    d.credentials = credentials;
    d.engine = new s.SyncEngine({ ...credentials, store: d.store, state: new s.StateStore(path.join(tmp, `state-${d.name}`)), workspace: d.workspace, device: d.device });
    d.accept = s.peerAdmission(d.store, credentials);
  };
  open(A, await s.createRemote(A.store, A.device, recoveryKey, 'A'));
  open(B, await s.joinWithRecoveryKey(A.store, B.device, recoveryKey, 'B'));
  await s.replicate(A.store, B.store);
  const pass = async (d) => { const r = await d.engine.syncOnce(); assert.equal(r.status, 'synced', JSON.stringify(r)); return r; };
  await pass(A); await pass(B);

  const listen = async (d, extra = {}) => {
    const l = await startPeerListener({ replicaDir: d.replica, allowedDevices: () => d.engine.activeSigners() ?? [], accept: d.accept, cert: d.tls.cert, key: d.tls.key, log: () => {}, ...extra });
    closers.push(l); return l;
  };
  const LA = await listen(A), LB = await listen(B);
  const peerOf = (d, l) => ({ host: '127.0.0.1', port: l.port, deviceId: d.device.deviceId, spki: d.tls.pin, certificatePem: d.tls.cert });
  A.peers = [peerOf(B, LB)]; B.peers = [peerOf(A, LA)];
  /** What the worker does around each pass. */
  const round = (d, peers = d.peers) => s.replicateWithPeers(d.store, peers, {
    signer: s.deviceSigner(d.device), accept: d.accept, active: new Set((d.engine.activeSigners() ?? []).map((x) => x.deviceId)), connectMs: 1500,
  });

  await test('an edit on A appears on B after replication and a pass, both directions', async () => {
    A.workspace.edit('notes/hello.md', 'from A');
    await pass(A);
    const [pulled] = await round(B);
    assert.equal(pulled.state, 'ok', pulled.reason);
    assert.ok(pulled.downloaded >= 2, 'commit and blob came down');
    await pass(B);
    assert.equal(B.workspace.get('notes/hello.md'), 'from A');
    B.workspace.edit('notes/hello.md', 'from B');
    await pass(B);
    const [pushed] = await round(B);
    assert.ok(pushed.uploaded >= 2, 'B pushed to A through its listener');
    await pass(A);
    assert.equal(A.workspace.get('notes/hello.md'), 'from B');
  });

  await test('replicating twice is a no-op', async () => {
    await round(A);
    for (const d of [A, B]) {
      const [again] = await round(d);
      assert.deepEqual([again.state, again.uploaded, again.downloaded, again.refused], ['ok', 0, 0, 0]);
    }
  });

  await test('both edit: a conflict copy, as with any store', async () => {
    A.workspace.edit('notes/clash.md', 'one'); B.workspace.edit('notes/clash.md', 'two');
    await pass(A); await pass(B);
    await round(A);
    await pass(A); await pass(B); await round(A); await pass(A); await pass(B);
    for (const d of [A, B]) assert.ok([...d.workspace.files.keys()].some((p) => p.includes('(conflict')), `${d.name} has the conflict copy`);
    assert.deepEqual([...A.workspace.files.keys()].sort(), [...B.workspace.files.keys()].sort());
  });

  await test('an offline peer is skipped quickly with a reason; local sync goes on', async () => {
    const gone = await startPeerListener({ replicaDir: B.replica, allowedDevices: () => [], cert: B.tls.cert, key: B.tls.key, log: () => {} });
    await gone.close();
    const t0 = performance.now();
    const [offline] = await round(A, [{ ...peerOf(B, gone) }]);
    assert.equal(offline.state, 'offline');
    assert.ok(offline.reason, 'a reason for the status');
    assert.ok(performance.now() - t0 < 5000, 'no long stall');
    assert.match(s.peerReason([offline]), /not reachable/);
    A.workspace.edit('notes/local.md', 'still syncing');
    await pass(A);
  });

  await test('TLS: a wrong pin is refused before any request', async () => {
    let requests = 0;
    const counted = await hostile(new Map(), () => { requests++; return false; });
    const [wrong] = await round(A, [{ ...counted, spki: A.tls.pin }]);
    assert.equal(wrong.state, 'offline');
    assert.match(wrong.reason, /pinned key/);
    assert.equal(requests, 0, 'no signed request reached the unpinned peer');
    assert.equal((await round(A, [counted]))[0].state, 'ok', 'the right pin connects');
    assert.ok(requests > 0);
  });

  await test('TLS: a different certificate is refused during the handshake', async () => {
    let requests = 0;
    const server = await hostile(new Map(), () => { requests++; return false; });
    const peer = { ...server, spki: A.tls.pin, certificatePem: A.tls.cert };
    const saved = s.parsePeerTarget({ kind: 'peer', replica: A.replica, peers: [peer] });
    assert.throws(() => s.parsePeerTarget({ ...saved, peers: [{ ...peer, certificatePem: B.tls.cert }] }), /pinned key/);
    await assert.rejects(s.peerStore(saved.peers[0], s.deviceSigner(A.device)).list(''), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    assert.equal(requests, 0, 'no signed request reached the peer');
  });

  await test('an unknown device is refused; a device outside the registry is not replicated with', async () => {
    const stranger = s.peerStore(peerOf(A, LA), s.deviceSigner(s.generateDeviceKeys()));
    await assert.rejects(stranger.list(''), (e) => e.status === 401);
    await assert.rejects(stranger.putOnce(`blobs/aa/${'a'.repeat(64)}`, enc.encode('x')), (e) => e.status === 401);
    const unsigned = await new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port: LA.port, path: '/list?prefix=', ca: [A.tls.cert] }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));
    assert.equal(unsigned, 401);
    const [skipped] = await round(A, [{ ...peerOf(B, LB), deviceId: 'f'.repeat(32) }]);
    assert.equal(skipped.state, 'skipped');
  });

  await test('mailbox/ is never listed, served, accepted or replicated', async () => {
    const mailbox = `mailbox/${'c'.repeat(32)}.m`;
    await A.store.putOnce(mailbox, enc.encode('pairing secret'));
    await round(B);
    assert.equal(await B.store.get(mailbox, 100), null);
    const asB = s.peerStore(peerOf(A, LA), s.deviceSigner(B.device));
    await assert.rejects(asB.get(mailbox, 100), (e) => e.status === 403);
    await assert.rejects(asB.list('mailbox/'), (e) => e.status === 403);
    await assert.rejects(asB.putOnce(`mailbox/${'d'.repeat(32)}.m`, enc.encode('x')), (e) => e.status === 403);
    assert.ok(!(await asB.list('')).some((n) => n.startsWith('mailbox/')));
    await assert.rejects(asB.putOnce(`log/${A.device.deviceId}/999.c`, enc.encode('forged')), (e) => e.status === 403, 'the listener admits uploads too');
    assert.equal(await A.store.get(`log/${A.device.deviceId}/999.c`, 100), null);
  });

  /** A hostile peer: a TLS server (B's pinned certificate) answering from `objects`, or `handler`. */
  async function hostile(objects, handler) {
    const server = https.createServer({ cert: B.tls.cert, key: B.tls.key }, (req, res) => {
      if (handler?.(req, res)) return;
      if (req.method === 'PUT') { req.resume(); req.on('end', () => { res.writeHead(201, { 'content-length': 2 }); res.end('{}'); }); return; }
      const url = new URL(req.url, 'https://x');
      if (url.pathname === '/list') { const body = JSON.stringify({ names: [...objects.keys()].sort(), next: null }); res.writeHead(200, { 'content-length': Buffer.byteLength(body) }); return res.end(body); }
      const bytes = objects.get(url.pathname.slice(3));
      if (!bytes) { res.writeHead(404, { 'content-length': 2 }); return res.end('{}'); }
      res.writeHead(200, { 'content-length': bytes.length }); res.end(bytes);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    closers.push({ close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
    return peerOf(B, server.address());
  }
  const snapshot = async (d) => new Map(await Promise.all((await d.store.list('')).filter((n) => !n.startsWith('mailbox/')).map(async (n) => [n, await d.store.get(n, 64 << 20)])));

  await test('truncated and malformed peer answers write nothing', async () => {
    const before = (await A.store.list('')).length;
    const fake = `blobs/ee/${'e'.repeat(64)}`;
    const truncated = await hostile(new Map([[fake, new Uint8Array(10)]]), (req, res) => {
      if (!req.url.startsWith('/o/')) return false;
      res.writeHead(200, { 'content-length': 1000 }); res.write(Buffer.alloc(10)); setTimeout(() => res.destroy(), 20); return true;
    });
    const [cut] = await round(A, [truncated]);
    assert.equal(cut.state, 'offline', 'a cut-off body is a transport failure');
    assert.equal(await A.store.get(fake, 100), null);
    for (const body of ['not json', JSON.stringify({ names: ['../escape'] }), JSON.stringify({ names: ['log/zz/1.c'] }), JSON.stringify({ names: [fake, fake] })]) {
      const bad = await hostile(new Map(), (req, res) => { res.writeHead(200, { 'content-length': Buffer.byteLength(body) }); res.end(body); return true; });
      const [r] = await round(A, [bad]);
      assert.equal(r.state, 'offline', body);
      assert.match(r.reason, /invalid listing/i);
    }
    assert.equal((await A.store.list('')).length, before);
    const endless = s.createNeuronServerStore({ endpoint: `https://127.0.0.1:${(await hostile(new Map(), (req, res) => {
      const after = new URL(req.url, 'https://x').searchParams.get('after') ?? '';
      const n = after ? parseInt(after.slice(9, 17), 16) + 1 : 0;
      const name = `blobs/00/00${n.toString(16).padStart(6, '0')}${'0'.repeat(56)}`;
      const body = JSON.stringify({ names: [name], next: name }); res.writeHead(200, { 'content-length': Buffer.byteLength(body) }); res.end(body); return true;
    })).port}` }, s.deviceSigner(A.device), { agents: s.peerAgents(B.tls.pin, B.tls.cert), retry: { attempts: 1 }, maxListNames: 50 });
    await assert.rejects(endless.list(''), /too long/);
  });

  await test('a hostile peer can withhold or replay, not forge: nothing rolls back', async () => {
    const before = await snapshot(A), files = A.workspace.get('notes/hello.md');
    const ours = (await A.store.list(`log/${A.device.deviceId}/`)).sort((x, y) => Number(x.split('/')[2].slice(0, -2)) - Number(y.split('/')[2].slice(0, -2)));
    const next = Number(ours.at(-1).split('/')[2].slice(0, -2)) + 1;
    const objects = new Map([...before].filter(([n]) => !n.startsWith('log/')).slice(0, 3)); // withheld: most of it
    objects.set(`log/${A.device.deviceId}/${next}.c`, before.get(ours[0])); // an old commit replayed at a new position
    objects.set(`log/${B.device.deviceId}/999.c`, enc.encode('forged commit')); // a forgery
    objects.set(`checkpoints/${'0'.repeat(64)}.k`, enc.encode('not at its hash'));
    objects.set(`devices/${'0'.repeat(32)}.json`, before.get(`devices/${A.device.deviceId}.json`)); // an identity under another id
    objects.set(ours[0], enc.encode('equivocation at a known name'));
    const [r] = await round(A, [await hostile(objects)]);
    assert.equal(r.state, 'ok', r.reason);
    assert.equal(r.downloaded, 0);
    assert.equal(r.refused, 4, 'replay, forgery, bad checkpoint and bad identity refused');
    assert.deepEqual(await snapshot(A), before, 'the replica is unchanged: the known name kept its bytes');
    await pass(A);
    assert.equal(A.workspace.get('notes/hello.md'), files);
  });

  await test('an object over the cap is refused; the rest still replicate', async () => {
    const small = await listen(B, { maxObjectBytes: 16_384 });
    const big = `blobs/bb/${'b'.repeat(64)}`;
    await A.store.putOnce(big, new Uint8Array(40_000));
    A.workspace.edit('notes/after-cap.md', 'small things still go'); await pass(A);
    const [r] = await round(A, [peerOf(B, small)]);
    assert.equal(r.state, 'ok', r.reason);
    assert.ok(r.refused === 1 && r.uploaded >= 2, JSON.stringify(r));
    assert.equal(await B.store.get(big, 1 << 20), null);
    await pass(B);
    assert.equal(B.workspace.get('notes/after-cap.md'), 'small things still go');
    const pulled = await s.replicate(new s.FolderStore(B.replica), A.store, { maxBytes: 16_384 });
    assert.ok(pulled.refused >= 1, 'a downloader refuses an object over its own cap too');
    fs.rmSync(path.join(A.replica, 'blobs', 'bb'), { recursive: true });
  });

  await test('a removed device is refused by the listener', async () => {
    const C = node('c');
    open(C, await s.joinWithRecoveryKey(A.store, C.device, recoveryKey, 'C'));
    await pass(A);
    const asC = s.peerStore(peerOf(A, LA), s.deviceSigner(C.device));
    assert.ok((await asC.list('devices/')).length >= 3, 'an active device may list');
    const { epoch } = await A.engine.devices();
    await A.engine.removeDevice(C.device.deviceId, recoveryKey, epoch + 1, s.generateWorkspaceKey());
    await pass(A);
    assert.ok(!A.engine.activeSigners().some((d) => d.deviceId === C.device.deviceId));
    await assert.rejects(s.peerStore({ ...peerOf(A, LA) }, s.deviceSigner(C.device), 1500).list('devices/'), (e) => e.status === 401);
    await round(B); await pass(B);
    assert.ok(!B.engine.activeSigners().some((d) => d.deviceId === C.device.deviceId), 'B learnt the removal and the new key through the peer');
  });
} finally {
  for (const c of closers) await c.close();
  // Windows can hold a just-closed socket's files a moment longer: cleanup is best effort.
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { console.warn(`sync-peer: scratch left behind (${e.code})`); }
}
console.log(`sync-peer: ${passed} checks passed`);

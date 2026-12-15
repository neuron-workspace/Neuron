// Sync Phase 5 (P5a): seeded byte-mutation fuzz of the Neuron Server, over raw
// sockets (fetch refuses malformed bytes). A validly signed request is built,
// then 1-3 bytes of its request line, signed headers or body are flipped: it
// must never succeed, never cause a 5xx or a stack trace, and never create an
// object. Mutations anywhere in the header block must not cause a 5xx either.
// Run: node tools/unit/sync-server-fuzz.test.mjs [--seed=N]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { root, removeSyncScratch } from './sync-test-helpers.mjs';
import { signed, startTestServer, testKey } from './helpers/neuron-server.mjs';

const SEED = Number(process.argv.find((a) => a.startsWith('--seed='))?.slice(7) ?? 0x5eed5);
const ROUNDS = Number(process.env.SYNC_FUZZ_ROUNDS ?? 250);
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-server-fuzz-'));
const logged = [];
const server = await startTestServer({ dataDir: path.join(tmp, 'data'), maxObjectBytes: 4096, log: (line) => logged.push(line) });
const key = testKey();
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name} (seed ${SEED})`); throw e; }
}
/** mulberry32 */
const prng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; }; };
const next = prng(SEED);

/** Request bytes, and the byte ranges that the signature (or the route) protects. */
function build(method, url, headers, body = '') {
  const parts = [], guarded = [];
  let at = 0;
  const add = (text, guard = false) => { if (guard) guarded.push([at, at + text.length]); parts.push(text); at += text.length; };
  add(`${method} `, true); add(url, true); add(' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n');
  for (const [name, value] of Object.entries(headers)) { add(`${name}: `); add(String(value), name.startsWith('x-neuron-')); add('\r\n'); }
  add(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
  add(body, true);
  return { bytes: Buffer.from(parts.join(''), 'latin1'), guarded, headerEnd: at - body.length };
}

function mutate(bytes, positions) {
  const out = Buffer.from(bytes), touched = [];
  for (let i = 0, n = 1 + (next() % 3); i < n; i++) {
    const p = positions[next() % positions.length];
    out[p] ^= 1 + (next() % 255);
    touched.push(p);
  }
  return { out, touched };
}

/** Send bytes, half-close, and read the status (null when the server just closed). */
function send(bytes) {
  return new Promise((resolve) => {
    const socket = net.connect(server.port, '127.0.0.1');
    const chunks = [];
    const done = () => { const text = Buffer.concat(chunks).toString('latin1'); resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]) || null, text }); };
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('data', (c) => chunks.push(c));
    socket.on('close', done);
    socket.on('error', () => {});
    socket.end(bytes);
  });
}
const range = (ranges) => ranges.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
const inside = (p, ranges) => ranges.some(([a, b]) => p >= a && p < b);
const listing = async () => JSON.parse((await signed(server.origin, key, 'GET', '/list?prefix=')).text).names;
const noStack = (text, what) => assert.ok(!/\n\s+at |Error:|node:internal|[A-Z]:\\|\/home\//.test(text), `${what}: ${text}`);

try {
  assert.equal(await server.enroll(key.deviceId, key.publicKey), 201);
  const known = `blobs/ab/${'ab'.repeat(32)}`;
  assert.equal((await signed(server.origin, key, 'PUT', `/o/${known}`, 'stored')).status, 201);
  const before = await listing();
  const requests = () => [
    ['GET', '/health', ''], ['GET', `/o/${known}`, ''], ['GET', '/list?prefix=blobs%2F&after=', ''],
    ['PUT', `/o/log/${'c'.repeat(32)}/${1 + (next() % 9)}.c`, 'fuzz body'], ['PUT', `/o/${known}`, 'overwrite?'],
    ['DELETE', `/o/mailbox/${'d'.repeat(32)}.m`, ''], ['GET', '/events?after=', ''],
  ];

  await test(`signed bytes (request line, X-Neuron-* values, body) mutated: never accepted (${ROUNDS} seeded rounds)`, async () => {
    const seen = new Set();
    for (let round = 0; round < ROUNDS; round++) {
      const all = requests(), [method, url, body] = all[next() % all.length];
      const { bytes, guarded } = build(method, url, key.headers(method, url, body), body);
      const { out } = mutate(bytes, range(guarded));
      const r = await send(out);
      seen.add(r.status);
      assert.ok(r.status === null || (r.status >= 400 && r.status < 500), `round ${round}: ${method} ${url} -> ${r.status}\n${out.toString('latin1')}`);
      noStack(r.text, `round ${round}`);
    }
    assert.ok(seen.has(401) && seen.has(400), `refusals seen: ${[...seen]}`);
  });

  await test('path tampering: a signed path changed in any byte is refused', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const url = `/o/${known}`;
      const { bytes, guarded } = build('GET', url, key.headers('GET', url));
      const { out } = mutate(bytes, range([guarded[1]]));
      const r = await send(out);
      assert.ok(r.status === null || [400, 401, 404, 405, 414].includes(r.status), `round ${round}: ${r.status} ${out.toString('latin1').split('\r\n')[0]}`);
    }
  });

  await test('any header byte mutated: no 5xx, no stack; success only when the signed bytes are intact', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const all = requests(), [method, url, body] = all[next() % all.length];
      if (url.startsWith('/events')) continue; // a valid long-poll would wait 25 s
      const { bytes, guarded, headerEnd } = build(method, url, key.headers(method, url, body), body);
      const { out, touched } = mutate(bytes, Array.from({ length: headerEnd }, (_, i) => i));
      const r = await send(out);
      assert.ok(r.status === null || r.status < 500, `round ${round}: ${r.status}\n${out.toString('latin1')}`);
      if (r.status !== null && r.status < 300) assert.ok(touched.every((p) => !inside(p, guarded)), `round ${round}: accepted with signed bytes changed`);
      noStack(r.text, `round ${round}`);
    }
  });

  await test('enrolment fuzz: a mutated token, id or key is refused and does not spend the token', async () => {
    const other = testKey(), token = server.token();
    const body = JSON.stringify({ token, deviceId: other.deviceId, publicKey: other.publicKey });
    const values = [token, other.deviceId, other.publicKey].map((v) => { const a = body.indexOf(v); return [a, a + v.length]; });
    for (let round = 0; round < ROUNDS; round++) {
      const { bytes } = build('POST', '/enroll', {}, body);
      const offset = bytes.length - Buffer.byteLength(body);
      const { out } = mutate(bytes, range(values.map(([a, b]) => [a + offset, b + offset])));
      const r = await send(out);
      assert.equal(r.status, 403, `round ${round}: ${r.status}`);
      assert.ok(r.text.endsWith('{"error":"forbidden"}'), 'every refusal is the same');
    }
    assert.equal(await server.enroll(other.deviceId, other.publicKey, token), 201);
  });

  await test('after the fuzz: nothing was created or changed, the server still answers, nothing leaked to its log', async () => {
    assert.deepEqual(await listing(), before);
    assert.equal((await signed(server.origin, key, 'GET', `/o/${known}`)).text, 'stored');
    assert.equal((await signed(server.origin, key, 'GET', '/health')).status, 200);
    for (const line of logged) { assert.match(line, /^neuron-server: request failed \([A-Za-z_]+\)$/); noStack(line, 'log'); }
  });
} finally {
  await server.close();
  await removeSyncScratch(tmp, '.sync-server-fuzz-');
}
console.log(`sync-server-fuzz: ${passed} checks passed (seed ${SEED})`);

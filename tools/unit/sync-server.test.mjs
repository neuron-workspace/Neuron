// Sync Phase 5 (P5a): the Neuron Server as an admin runs it -- the real CLI in a
// child process on a loopback port with a temp data directory. Enrolment, request
// signatures, create-only writes, limits, append-only, names, long-poll, and that
// nothing secret (tokens, signatures, bodies) or any stack trace reaches its output.
// Seeded fuzzing: sync-server-fuzz.test.mjs. The client store: sync-server-client.test.mjs.
// Run: node tools/unit/sync-server.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './sync-test-helpers.mjs';
import { raw, signed, testKey } from './helpers/neuron-server.mjs';
import { mintToken } from '../../server/lib/auth.mjs';

const script = path.join(root, 'server', 'neuron-server.mjs');
const tmp = fs.mkdtempSync(path.join(root, 'tools', '.sync-server-'));
const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const noStack = (text) => assert.ok(!/\n\s+at |Error:|node:internal/.test(text), `stack-like output: ${text}`);
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}`); throw e; }
}

/** The CLI as a server: resolves with its origin once it prints it. */
async function serve(dataDir, ...flags) {
  const child = spawn(process.execPath, [script, '--data', dataDir, '--port', '0', ...flags]);
  let output = '';
  child.stdout.on('data', (b) => { output += b; }); child.stderr.on('data', (b) => { output += b; });
  for (let i = 0; i < 250 && !/listening on (\S+)/.test(output); i++) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const origin = /listening on (http\S+)/.exec(output)?.[1];
  assert.ok(origin, `server did not start: ${output}`);
  return { child, origin, output: () => output, stop: async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    child.kill(); await exited;
  } };
}

const secrets = []; // every token and signature sent, to look for in the output
const remember = (headers) => { secrets.push(headers['x-neuron-sig']); return headers; };
const data = path.join(tmp, 'data');
const main = await serve(data, '--append-only', '--max-object-bytes', '1024', '--quota-objects', '5', '--quota-bytes', '2500');
const { origin } = main;
const key = testKey();
const call = (method, url, body = '', overrides = {}) => raw(origin, method, url, remember(key.headers(method, url, body, overrides)), body);

try {
  await test('the CLI fails in one line, never with a stack', () => {
    for (const args of [[], ['token'], ['--data', tmp, '--host', '0.0.0.0'], ['--data', tmp, '--cert', 'missing.pem', '--key', 'missing.pem'],
      ['--data', tmp, '--port', 'x'], ['--data', tmp, '--frobnicate', '1'], ['revoke', 'zz', '--data', tmp], ['--data', tmp, '--behind-proxy', 'proxy.example'],
      ['--data', tmp, '--objects', tmp]]) {
      const r = cli(...args);
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /^neuron-server: [^\n]+\n$/, args.join(' '));
      noStack(r.stderr);
    }
  });

  let token;
  await test('a token is printed once, works once, and every refusal looks the same', async () => {
    const r = cli('token', '--data', data);
    assert.equal(r.status, 0);
    token = r.stdout.trim(); secrets.push(token);
    assert.match(token, /^[0-9a-f]{96}$/);
    const tokenFiles = fs.readdirSync(path.join(data, 'server', 'tokens'));
    assert.ok(tokenFiles.every((f) => !fs.readFileSync(path.join(data, 'server', 'tokens', f), 'utf8').includes(token.slice(32))), 'only a hash is stored');
    const enroll = (body) => raw(origin, 'POST', '/enroll', {}, typeof body === 'string' ? body : JSON.stringify(body));
    const other = testKey();
    const expired = mintToken(data, 1, Date.now() - 120_000).token; secrets.push(expired);
    const refusals = [
      await enroll('{not json'), await enroll({ token, deviceId: other.deviceId, publicKey: key.publicKey }), // id not derived from the key
      await enroll({ token: `${token.slice(0, 32)}${'0'.repeat(64)}`, deviceId: key.deviceId, publicKey: key.publicKey }), // wrong secret
      await enroll({ token: '1'.repeat(96), deviceId: key.deviceId, publicKey: key.publicKey }), // unknown id
      await enroll({ token: expired, deviceId: key.deviceId, publicKey: key.publicKey }),
      await enroll({ token: token.toUpperCase(), deviceId: key.deviceId, publicKey: key.publicKey }),
      await enroll(JSON.stringify({ token, deviceId: key.deviceId, publicKey: key.publicKey }).padEnd(2000)), // over the size cap
    ];
    for (const refusal of refusals.slice(0, -1)) assert.deepEqual([refusal.status, refusal.text], [403, '{"error":"forbidden"}']);
    assert.equal(refusals.at(-1).status, 413);
    assert.equal((await enroll({ token, deviceId: key.deviceId, publicKey: key.publicKey })).status, 201, 'the refusals did not spend it');
    assert.equal((await enroll({ token, deviceId: other.deviceId, publicKey: other.publicKey })).status, 403, 'single use');
    const second = cli('token', '--data', data).stdout.trim(); secrets.push(second);
    assert.equal((await enroll({ token: second, deviceId: key.deviceId, publicKey: key.publicKey })).status, 409, 'already enrolled');
    assert.equal((await enroll({ token: second, deviceId: other.deviceId, publicKey: other.publicKey })).status, 201, 'a 409 does not spend the token');
    assert.deepEqual(cli('devices', '--data', data).stdout.trim().split('\n').sort(), [key.deviceId, other.deviceId].sort());
    assert.equal(cli('revoke', other.deviceId, '--data', data).stdout, 'revoked\n');
    assert.equal((await signed(origin, other, 'GET', '/health')).status, 401, 'a revoked device is refused at once');
  });

  await test('signatures: good, bad, wrong body, replayed, skewed, unknown device, tampered path or method', async () => {
    assert.deepEqual(await call('GET', '/health').then((r) => [r.status, r.text]), [200, '{"ok":true}']);
    const denied = '{"error":"unauthorized"}';
    const expectDenied = async (promise, what) => assert.deepEqual(await promise.then((r) => [r.status, r.text]), [401, denied], what);
    await expectDenied(call('GET', '/health', '', { 'x-neuron-sig': '00'.repeat(64) }), 'bad signature');
    await expectDenied(raw(origin, 'PUT', '/o/neuron-sync.json', remember(key.headers('PUT', '/o/neuron-sync.json', 'signed body')), 'other body'), 'wrong body hash');
    const once = remember(key.headers('GET', '/health'));
    assert.equal((await raw(origin, 'GET', '/health', once)).status, 200);
    await expectDenied(raw(origin, 'GET', '/health', once), 'replayed nonce');
    for (const skew of [-121_000, 121_000]) await expectDenied(raw(origin, 'GET', '/health', remember(key.headers('GET', '/health', '', {}, Date.now() + skew))), `skew ${skew}`);
    assert.equal((await raw(origin, 'GET', '/health', remember(key.headers('GET', '/health', '', {}, Date.now() - 100_000)))).status, 200, 'within 120 s');
    await expectDenied(signed(origin, testKey(), 'GET', '/health'), 'unknown device');
    await expectDenied(raw(origin, 'GET', '/health', { ...remember(key.headers('GET', '/health')), 'x-neuron-device': testKey().deviceId }), 'another device id');
    const upper = remember(key.headers('GET', '/health'));
    await expectDenied(raw(origin, 'GET', '/health', { ...upper, 'x-neuron-sig': upper['x-neuron-sig'].toUpperCase() }), 'non-canonical hex');
    await expectDenied(raw(origin, 'GET', '/health', {}), 'no headers');
    const target = '/o/neuron-sync.json';
    for (const variant of ['/o//neuron-sync.json', '/o/./neuron-sync.json', '/o/%6eeuron-sync.json', '/o/neuron-sync.json?', '/O/neuron-sync.json', '/o/x/../neuron-sync.json', '/o\\neuron-sync.json', '/list?prefix=']) {
      const r = await raw(origin, 'GET', variant, remember(key.headers('GET', target)));
      assert.ok([400, 401, 404].includes(r.status), `${variant}: ${r.status}`);
    }
    await expectDenied(raw(origin, 'DELETE', `/o/mailbox/${'a'.repeat(32)}.m`, remember(key.headers('GET', `/o/mailbox/${'a'.repeat(32)}.m`))), 'method swapped');
  });

  await test('create-only, size cap, quota (bytes and objects), append-only, names', async () => {
    assert.equal((await call('PUT', '/o/neuron-sync.json', 'SECRET-BODY-one')).status, 201);
    assert.equal((await call('PUT', '/o/neuron-sync.json', 'SECRET-BODY-two')).status, 409);
    assert.equal((await call('GET', '/o/neuron-sync.json')).text, 'SECRET-BODY-one');
    assert.equal((await call('GET', `/o/devices/${'a'.repeat(32)}.json`)).status, 404);
    assert.equal((await call('PUT', `/o/blobs/aa/${'a'.repeat(64)}`, 'x'.repeat(1025))).status, 413, 'over the object cap');
    const blob = (c) => `/o/blobs/${c}${c}/${c.repeat(64)}`;
    assert.equal((await call('PUT', blob('1'), 'x'.repeat(1000))).status, 201);
    assert.equal((await call('PUT', blob('2'), 'x'.repeat(1000))).status, 201);
    assert.equal((await call('PUT', blob('3'), 'x'.repeat(1000))).status, 413, 'over the byte quota');
    for (const c of ['4', '5', '6']) assert.equal((await call('PUT', blob(c), 'y')).status, c === '6' ? 413 : 201, `object ${c}`);
    assert.equal((await call('PUT', blob('5'), 'y')).status, 409, 'a duplicate is still a conflict at the object quota');
    assert.ok([400, 411].includes((await call('PUT', blob('7'), 'y', { 'transfer-encoding': 'chunked' })).status), 'chunked uploads are refused');
    assert.equal(fs.readdirSync(path.join(data, 'objects')).filter((f) => f.startsWith('.')).length, 0, 'no temp files left');
    const box = `/o/mailbox/${'b'.repeat(32)}.m`;
    assert.equal((await call('DELETE', box)).status, 403, 'append-only refuses every DELETE');
    for (const bad of ['/o/invalid', '/o/log/x/1.c', '/o/keys/01/recovery.env', `/o/blobs/aa/${'b'.repeat(64)}`, '/o/neuron-sync.json/x', `/o/log/${'a'.repeat(32)}/9007199254740992.c`]) {
      assert.equal((await call('GET', bad)).status, 400, bad);
      assert.equal((await call('PUT', bad, 'x')).status, 400, bad);
    }
    for (const bad of ['/list?prefix=x', '/list?prefix=&prefix=', '/list?prefix=&other=1', '/list?prefix=&after=nope', '/events?after=nope']) assert.equal((await call('GET', bad)).status, 400, bad);
    const listed = JSON.parse((await call('GET', '/list?prefix=blobs%2F')).text);
    assert.deepEqual(listed, { names: ['1', '2', '4', '5'].map((c) => blob(c).slice(3)), next: null });
  });

  await test('long-poll: a new log object wakes a waiting /events at once; plain mode allows mailbox DELETE', async () => {
    const log = `log/${'c'.repeat(32)}/1.c`;
    const started = Date.now();
    const freshServer = await serve(path.join(tmp, 'events'));
    const evKey = testKey();
    const t = cli('token', '--data', path.join(tmp, 'events')).stdout.trim(); secrets.push(t);
    assert.equal((await raw(freshServer.origin, 'POST', '/enroll', {}, JSON.stringify({ token: t, deviceId: evKey.deviceId, publicKey: evKey.publicKey }))).status, 201);
    const evCall = (method, url, body = '') => raw(freshServer.origin, method, url, remember(evKey.headers(method, url, body)), body);
    const waiting = evCall('GET', '/events?after=');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await evCall('PUT', `/o/mailbox/${'d'.repeat(32)}.m`, 'm')).status, 201, 'not a log object: it keeps waiting');
    assert.equal((await evCall('PUT', `/o/${log}`, 'c')).status, 201);
    const woke = await waiting;
    assert.deepEqual(JSON.parse(woke.text).names, [log]);
    assert.ok(Date.now() - started < 5000, 'woken, not timed out');
    assert.deepEqual(JSON.parse((await evCall('GET', '/events?after=')).text).names, [log], 'existing objects answer at once');
    assert.equal((await evCall('DELETE', `/o/mailbox/${'d'.repeat(32)}.m`)).status, 204, 'without --append-only a mailbox DELETE works');
    assert.equal((await evCall('GET', `/o/mailbox/${'d'.repeat(32)}.m`)).status, 404);
    assert.equal((await evCall('DELETE', '/o/neuron-sync.json')).status, 403, 'but only a mailbox');
    await freshServer.stop();
    noStack(freshServer.output());
  });

  await test('the server output holds no token, signature, body or stack', async () => {
    await main.stop();
    const output = main.output();
    assert.match(output, /listening on http:\/\/127\.0\.0\.1:\d+ \(append-only\)/);
    for (const secret of secrets) assert.ok(!output.includes(secret), 'a token or signature was printed');
    assert.ok(!output.includes('SECRET-BODY'), 'an object body was printed');
    noStack(output);
  });
} finally {
  await main.stop().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`sync-server: ${passed} checks passed`);

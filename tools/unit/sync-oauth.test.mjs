import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { writeFileSync, rmSync } from 'node:fs';
import { root } from './sync-test-helpers.mjs';
import { startFakeOAuth } from './helpers/fake-oauth.mjs';

const output = await build({ stdin: { contents: "export * from './src/main/sync/oauth'; export * from './src/main/sync/oauth-callback';", resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const file = `${root}/tools/.oauth-test.tmp.cjs`;
writeFileSync(file, output.outputFiles[0].text);
let oauth; try { oauth = createRequire(import.meta.url)(file); } finally { rmSync(file, { force: true }); }
const fake = await startFakeOAuth();
const request = (url, headers = {}) => new Promise((resolve, reject) => {
  http.get(url, { headers, agent: false }, res => { let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, text })); }).on('error', reject);
});
const safe = error => { for (const secret of ['code-secret', 'refresh-secret', 'access-secret', 'rotated-secret']) assert(!String(error).includes(secret)); return true; };
async function scenario(change, provider = fake.provider) {
  let redirect;
  const promise = oauth.authorize(provider, { timeoutMs: 200, openBrowser: async url => {
    const p = fake.capture(url); redirect = p.get('redirect_uri');
    assert.equal(p.get('client_secret'), null);
    await change(redirect, p.get('state'));
  } });
  return { promise, closed: async () => { await assert.rejects(request(redirect)); } };
}
try {
  let callback;
  const success = await scenario(async (redirect, state) => {
    callback = `${redirect}?state=${state}&code=code-secret`;
    const result = await request(callback); assert.equal(result.status, 200); assert(!result.text.includes('secret'));
  });
  assert.equal((await success.promise).accessToken, 'access-secret'); await success.closed(); await assert.rejects(request(callback));
  for (const mutate of [
    (url, state) => request(`${url}?state=wrong&code=code-secret`),
    (url, state) => request(`${url.replace('/callback', '/wrong')}?state=${state}&code=code-secret`),
    (url, state) => request(`${url}?state=${state}&code=code-secret`, { Host: 'evil.example' }),
    (url, state) => request(`${url}?state=${state}&code=code-secret`, { Origin: 'https://evil.example' }),
  ]) {
    const s = await scenario(async (url, state) => assert.equal((await mutate(url, state)).status, 400));
    await assert.rejects(s.promise, safe); await s.closed();
  }
  const timeout = await scenario(async () => {}); await assert.rejects(timeout.promise, safe); await timeout.closed();
  fake.invalid = true;
  const invalid = await scenario(async (url, state) => { await request(`${url}?state=${state}&code=code-secret`); });
  await assert.rejects(invalid.promise, error => safe(error) && /invalid or expired/.test(error.message)); await invalid.closed();
  fake.invalid = false;
  fake.clientSecret = randomUUID();
  const desktop = await scenario(async (url, state) => {
    assert.equal((await request(`${url}?state=${state}&code=code-secret`)).status, 200);
  }, { ...fake.provider, clientSecret: fake.clientSecret });
  const store = new oauth.MemoryTokenStore(); await store.set(await desktop.promise); await desktop.closed();
  const results = await Promise.all(Array.from({ length: 20 }, () => oauth.refresh(fake.provider, store)));
  assert.equal(fake.refreshes, 1); assert(results.every(t => t.refreshToken === 'rotated-secret')); assert.equal((await store.get()).refreshToken, 'rotated-secret');
  assert.equal((await store.get()).clientSecret, fake.clientSecret);
  await oauth.revoke(fake.provider, store); assert(fake.revoked); assert.equal(await store.get(), null);
  let seed = 42; const original = '/callback?state=expected&code=code-secret';
  for (let i = 0; i < 1000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const index = seed % original.length; const mutated = original.slice(0, index) + String.fromCharCode((seed >>> 8) & 255) + original.slice(index + 1);
    const code = oauth.parseCallback(mutated, 'expected');
    if (code !== null) { assert(mutated.startsWith('/callback?')); assert.equal(new URLSearchParams(mutated.slice(10)).get('state'), 'expected'); }
  }
  console.log('  ok  OAuth callback, PKCE, refresh, revocation and mutation tests');
} finally { await fake.close(); }

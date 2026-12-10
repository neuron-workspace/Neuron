import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish/targets.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-s3-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { createTarget } = createRequire(import.meta.url)('../.publish-s3-test.cjs');
fs.rmSync(moduleFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-s3-'));
const files = ['index.html', 'nested/page.html'].map(name => {
  const bytes = Buffer.from(`content ${name}`);
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), bytes);
  return { path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const preview = { directory: dir, files, errors: [], strippedLinks: [] };
const requests = [];
let failSecond = false;
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => { requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = failSecond && req.method === 'PUT' && req.url.includes('nested') ? 500 : 200; res.end(); });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const config = { kind: 's3', endpoint, bucket: 'public-bucket', region: 'auto', prefix: 'site/' };
const credential = JSON.stringify({ accessKeyId: 'PUBLISHKEY', secretAccessKey: 'publish-secret' });
let adapter;
try {
  assert.throws(() => createTarget({ ...config, endpoint: 'http://192.0.2.1' }, () => credential), /https/i);
  assert.throws(() => createTarget({ ...config, prefix: '../' }, () => credential), /target/);
  assert.throws(() => createTarget({ ...config, publicBase: 'https://reader.example/?token=secret' }, () => credential), /public bucket URL/);
  adapter = createTarget({ ...config, publicBase: 'https://reader.example/bucket/' }, () => credential);
  await adapter.testConnection();
  assert.equal(requests.pop().method, 'HEAD');
  const result = await adapter.publish(preview);
  assert.match(result.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(result.keys, [`site/${result.id}/index.html`, `site/${result.id}/nested/page.html`]);
  assert.deepEqual(requests.map(r => [r.method, r.url]), result.keys.map(key => ['PUT', `/public-bucket/${key}?x-id=PutObject`]));
  for (let i = 0; i < files.length; i++) {
    assert.deepEqual(requests[i].body, fs.readFileSync(path.join(dir, files[i].path)));
    assert.match(requests[i].headers.authorization, /^AWS4-HMAC-SHA256 Credential=PUBLISHKEY\//);
    assert.doesNotMatch(requests[i].headers.authorization, /publish-secret|SYNC_KEY/);
    assert.match(requests[i].headers['content-type'], /^text\/html/);
  }
  assert.equal(result.url, `https://reader.example/bucket/${result.keys[0]}`);
  const progress = []; failSecond = true;
  await assert.rejects(adapter.publish(preview, entry => progress.push(entry)), /failed/);
  failSecond = false;
  // Only the in-flight PUT can be uncertain. A later file never sent will not be in the log.
  const last = progress.at(-1);
  assert.notEqual(last.id, result.id);
  assert.deepEqual(progress.map(p => [p.keys, p.pendingKey]), [
    [[], `site/${last.id}/index.html`], [[`site/${last.id}/index.html`], undefined],
    [[`site/${last.id}/index.html`], `site/${last.id}/nested/page.html`],
  ]);
  const failedAt = requests.length;
  await adapter.unpublish(last);
  assert.deepEqual(requests.slice(failedAt).map(r => r.url), [...last.keys, last.pendingKey].map(key => `/public-bucket/${key}?x-id=DeleteObject`));
  const before = requests.length;
  fs.writeFileSync(path.join(dir, files[1].path), 'changed');
  await assert.rejects(adapter.publish(preview), /changed/);
  assert.equal(requests.length, before);
  await assert.rejects(adapter.unpublish({ ...result, keys: ['site/../private.html'] }), /deployment/);
  await assert.rejects(adapter.unpublish({ ...result, keys: last.keys }), /deployment/);
  assert.equal(requests.length, before);
  await adapter.unpublish(JSON.parse(JSON.stringify(result)));
  assert.deepEqual(requests.slice(before).map(r => [r.method, r.url]), result.keys.map(key => ['DELETE', `/public-bucket/${key}?x-id=DeleteObject`]));
  const missing = createTarget(config, () => null);
  await assert.rejects(missing.publish({ ...preview, files: [files[0]] }), /failed/);
  missing.close();
  assert.equal(requests.length, before + 2);
} finally {
  adapter?.close();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
}

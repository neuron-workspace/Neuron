import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish/service.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-service-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { PublishService } = createRequire(import.meta.url)('../.publish-service-test.cjs');
fs.rmSync(moduleFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ipc-'));
const ws = path.join(dir, 'workspace'), userData = path.join(dir, 'data');
fs.mkdirSync(ws);
const note = path.join(ws, 'index.md');
const write = text => fs.writeFileSync(note, `---\npublish: true\n---\n${text}`);
write('hello');
const calls = [];
const codec = { available: true, encrypt: text => Buffer.from(`wrapped:${text}`), decrypt: bytes => bytes.toString().slice(8) };
const factory = (target, token) => ({
  testConnection: async () => { calls.push(['test', target, token()]); },
  publish: async preview => { calls.push(['publish', target, token(), preview.files.map(f => [f.path, fs.readFileSync(path.join(preview.directory, f.path), 'utf8')])]); return { id: 'deploy-1', url: 'https://site.example', keys: preview.files.map(f => f.path) }; },
  unpublish: async deployment => { calls.push(['unpublish', target, token(), deployment]); }, close() {},
});
try {
  const service = new PublishService(userData, codec, factory);
  assert.throws(() => service.save({ kind: 'netlify', site: 'site', token: 'leak' }));
  assert.throws(() => service.save({ kind: 'netlify', site: '../bad' }));
  service.save({ kind: 'netlify', site: 'site' });
  service.saveToken('netlify', 'secret-token');
  assert.ok(!JSON.stringify(service.list()).includes('secret-token'));
  assert.ok(!fs.readFileSync(path.join(userData, 'publish', 'tokens.json'), 'utf8').includes('secret-token'));
  await service.test('netlify');
  assert.deepEqual(calls[0], ['test', { kind: 'netlify', site: 'site' }, 'secret-token']);
  const first = service.preview(ws, 'netlify', false);
  assert.ok(first.files.length && first.added.includes('index.html'));
  assert.equal(first.directory, undefined);
  await assert.rejects(service.publish(ws, 'netlify', 'a'.repeat(64)));
  write('changed');
  await assert.rejects(service.publish(ws, 'netlify', first.hash), /changed/);
  assert.equal(calls.length, 1);
  const metadataPreview = service.preview(ws, 'netlify', false);
  fs.writeFileSync(note, '---\npublish: true\ntitle: hidden metadata\n---\nchanged');
  await assert.rejects(service.publish(ws, 'netlify', metadataPreview.hash), /changed/);
  const credentialPreview = service.preview(ws, 'netlify', false);
  service.saveToken('netlify', 'secret-token');
  await assert.rejects(service.publish(ws, 'netlify', credentialPreview.hash), /changed/);
  const second = service.preview(ws, 'netlify', false);
  await service.publish(ws, 'netlify', second.hash);
  assert.equal(calls[1][0], 'publish');
  assert.deepEqual(calls[1][3].map(f => f[0]), second.files.map(f => f.path));
  await assert.rejects(service.publish(ws, 'netlify', second.hash));
  const next = service.preview(ws, 'netlify', false);
  assert.deepEqual(next.added, []); assert.deepEqual(next.changed, []); assert.deepEqual(next.removed, []);
  service.save({ kind: 'netlify', site: 'other' });
  await assert.rejects(service.publish(ws, 'netlify', next.hash));
  await service.unpublish(ws, 'netlify');
  assert.deepEqual(calls[2], ['unpublish', { kind: 'netlify', site: 'site' }, 'secret-token', { id: 'deploy-1', url: 'https://site.example', keys: second.files.map(f => f.path) }]);
  await assert.rejects(service.unpublish(ws, 'netlify'));
  // A failed upload is durable, and unpublish uses the saved target after restart.
  const partialCalls = [];
  const partialFactory = target => ({
    async publish(preview, progress) { progress({ id: 'partial', url: '', keys: [preview.files[0].path] }); throw new Error('upload failed'); },
    async unpublish(deployment) { partialCalls.push({ target, deployment }); }, close() {},
  });
  service.save({ kind: 'netlify', site: 'partial-site' });
  const partialService = new PublishService(userData, codec, partialFactory);
  const partialPreview = partialService.preview(ws, 'netlify', false);
  await assert.rejects(partialService.publish(ws, 'netlify', partialPreview.hash), /upload failed/);
  partialService.save({ kind: 'netlify', site: 'changed-site' });
  const restarted = new PublishService(userData, codec, partialFactory);
  await restarted.unpublish(ws, 'netlify');
  assert.deepEqual(partialCalls, [{ target: { kind: 'netlify', site: 'partial-site' }, deployment: { id: 'partial', url: '', keys: [partialPreview.files[0].path] } }]);
  await assert.rejects(restarted.unpublish(ws, 'netlify'), /No publish log/);
  service.remove('netlify'); service.clearToken('netlify');
  assert.deepEqual(service.list(), []);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

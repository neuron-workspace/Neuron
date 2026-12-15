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
  const published = await service.publish(ws, 'netlify', second.hash);
  assert.equal(published.url, 'https://site.example/');
  assert.match(published.ref, /^[a-f0-9]{32}$/);
  assert.equal(calls[1][0], 'publish');
  assert.deepEqual(calls[1][3].map(f => f[0]), second.files.map(f => f.path));
  // The log is in userData, written before publish resolved, and holds what was sent but no credential.
  const logs = () => fs.readdirSync(path.join(userData, 'publish')).filter(name => name.startsWith('log-'));
  assert.equal(logs().length, 1);
  const logText = fs.readFileSync(path.join(userData, 'publish', logs()[0]), 'utf8');
  assert.ok(!logText.includes('secret-token'));
  const logged = JSON.parse(logText).entries;
  assert.deepEqual(logged.map(e => [e.ref, e.status, e.deployment.id, e.deployment.keys, e.files.map(f => f.path)]), [[published.ref, 'complete', 'deploy-1', second.files.map(f => f.path), second.files.map(f => f.path)]]);
  assert.ok(!fs.readdirSync(path.join(userData, 'publish')).some(name => name.endsWith('.tmp')), 'atomic writes leave no temp file');
  await assert.rejects(service.publish(ws, 'netlify', second.hash));
  const next = service.preview(ws, 'netlify', false);
  assert.deepEqual(next.added, []); assert.deepEqual(next.changed, []); assert.deepEqual(next.removed, []);
  service.save({ kind: 'netlify', site: 'other' });
  await assert.rejects(service.publish(ws, 'netlify', next.hash));
  assert.deepEqual(service.deployments(ws).deployments.map(d => [d.kind, d.ref, d.url, d.status, d.fileCount]), [['netlify', published.ref, 'https://site.example/', 'complete', second.files.length]]);
  await assert.rejects(service.unpublish(ws, 'netlify', 'b'.repeat(32)), /No such deployment/);
  await assert.rejects(service.unpublish(ws, 'netlify', '../x'), /Invalid/);
  assert.equal(calls.length, 2);
  // Unpublish is planned from the log alone: the logged target, not the one saved since.
  await service.unpublish(ws, 'netlify', published.ref);
  assert.deepEqual(calls[2], ['unpublish', { kind: 'netlify', site: 'site' }, 'secret-token', { id: 'deploy-1', url: 'https://site.example/', keys: second.files.map(f => f.path) }]);
  assert.deepEqual(logs(), [], 'the last entry removes the log file');
  assert.deepEqual(service.deployments(ws), { deployments: [], damaged: [] });
  await assert.rejects(service.unpublish(ws, 'netlify', published.ref), /No such deployment/);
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
  const [partial] = restarted.deployments(ws).deployments;
  assert.deepEqual([partial.status, partial.url], ['partial', '']);
  // A failed attempt is not the diff's baseline: everything is still new.
  assert.deepEqual(restarted.preview(ws, 'netlify', false).added, partialPreview.files.map(f => f.path));
  await restarted.unpublish(ws, 'netlify', partial.ref);
  assert.deepEqual(partialCalls, [{ target: { kind: 'netlify', site: 'partial-site' }, deployment: { id: 'partial', url: '', keys: [partialPreview.files[0].path] } }]);
  assert.deepEqual(logs(), []);
  // A provider URL that is not https is never stored or returned; the deployment is still logged.
  const badUrl = new PublishService(userData, codec, () => ({ async publish() { return { id: 'evil', url: 'javascript:alert(1)', keys: ['index.html'] }; }, async unpublish() {}, close() {} }));
  await assert.rejects(badUrl.publish(ws, 'netlify', badUrl.preview(ws, 'netlify', false).hash), /Invalid publish response/);
  const [evil] = badUrl.deployments(ws).deployments;
  assert.deepEqual([evil.url, evil.status], ['', 'partial']);
  await badUrl.unpublish(ws, 'netlify', evil.ref);
  // A damaged log is reported and kept, never reset.
  service.save({ kind: 'vercel', project: 'proj' }); service.saveToken('vercel', 'vercel-token');
  await service.publish(ws, 'vercel', service.preview(ws, 'vercel', false).hash);
  const vercelLog = path.join(userData, 'publish', logs()[0]);
  fs.writeFileSync(vercelLog, '{"entries":[{"ref":"nope"}]}');
  assert.deepEqual(service.deployments(ws), { deployments: [], damaged: ['vercel'] });
  assert.throws(() => service.preview(ws, 'vercel', false));
  assert.equal(fs.readFileSync(vercelLog, 'utf8'), '{"entries":[{"ref":"nope"}]}');
  fs.writeFileSync(vercelLog, 'null');
  assert.deepEqual(service.deployments(ws).damaged, ['vercel'], 'a JSON null log cannot erase the record');
  fs.writeFileSync(vercelLog, JSON.stringify({ entries: [{
    target: { kind: 'vercel', project: 'proj' },
    deployment: { id: 'legacy', url: 'https://legacy.example', keys: ['index.html'] },
    files: logged[0].files,
  }] }));
  const [legacy] = service.deployments(ws).deployments;
  assert.equal(legacy.url, 'https://legacy.example/');
  assert.equal(legacy.ref, new PublishService(userData, codec, factory).deployments(ws).deployments[0].ref);
  await service.unpublish(ws, 'vercel', legacy.ref);
  service.remove('vercel'); service.clearToken('vercel');

  // Each S3 publish uses a separate prefix. Unpublishing only removes the chosen deployment.
  const s3Calls = [];
  let failCleanup = false, seq = 0;
  const s3Factory = target => ({
    async publish(preview, progress) {
      const id = (seq++).toString(16).padStart(32, '0');
      const d = { id, url: `https://bucket.example/site/${id}/index.html`, keys: preview.files.map(f => `site/${id}/${f.path}`) };
      progress(d); return d;
    },
    async unpublish(deployment) { s3Calls.push(deployment.keys); if (failCleanup) throw new Error('offline'); }, close() {},
  });
  const s3 = new PublishService(userData, codec, s3Factory);
  const s3Target = { kind: 's3', endpoint: 'https://s3.example.test', region: 'auto', bucket: 'public-bucket', prefix: 'site/' };
  s3.save(s3Target);
  s3.saveToken('s3', JSON.stringify({ accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }), s3Target);
  fs.writeFileSync(path.join(ws, 'extra.md'), '---\npublish: true\n---\nextra');
  const original = await s3.publish(ws, 's3', s3.preview(ws, 's3', false).hash);
  fs.rmSync(path.join(ws, 'extra.md'));
  const shrunk = s3.preview(ws, 's3', false);
  assert.deepEqual(shrunk.removed, ['extra.html']);
  const latest = await s3.publish(ws, 's3', shrunk.hash);
  assert.notEqual(original.url, latest.url);
  assert.deepEqual(s3Calls, []);
  assert.equal(s3.deployments(ws).deployments.length, 2);
  failCleanup = true;
  await assert.rejects(s3.unpublish(ws, 's3', original.ref), /offline/);
  assert.equal(s3.deployments(ws).deployments.length, 2, 'keeps the logged deployment on failed removal');
  failCleanup = false;
  s3Calls.length = 0;
  await s3.unpublish(ws, 's3', original.ref);
  assert.deepEqual(s3Calls[0], ['_headers', 'extra.html', 'index.html', 'vercel.json'].map(file => `site/${'0'.repeat(32)}/${file}`));
  await s3.unpublish(ws, 's3', latest.ref);
  assert.deepEqual(s3Calls[1], ['_headers', 'index.html', 'vercel.json'].map(file => `site/${'0'.repeat(31)}1/${file}`));
  assert.deepEqual(logs(), []);
  service.remove('netlify'); service.clearToken('netlify'); s3.remove('s3');
  assert.deepEqual(service.list(), []);
  console.log('publish-ipc: log, partial, per-deployment unpublish and damage checks passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

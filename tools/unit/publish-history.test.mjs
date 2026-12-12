import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: "export { PublishService } from './src/main/ipc/publish/service'; export { createTarget } from './src/main/ipc/publish/targets';", resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const bundleModule = { exports: {} };
new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), bundleModule, bundleModule.exports);
const { PublishService, createTarget } = bundleModule.exports;

const codec = { available: true, encrypt: text => Buffer.from(`wrapped:${text}`), decrypt: bytes => bytes.toString().slice(8) };
const site = { kind: 'netlify', site: 'site' };
const bucket = { kind: 's3', endpoint: 'https://old.example', bucket: 'public-bucket', region: 'auto', prefix: 'site/' };
const alternate = { ...bucket, endpoint: 'https://new.example', bucket: 'other-bucket' };
const credentials = suffix => JSON.stringify({ accessKeyId: `access-${suffix}`, secretAccessKey: `secret-${suffix}`, sessionToken: `session-${suffix}` });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fixture(t) {
  // Long-form path: CI's temp dir is an 8.3 spelling (RUNNER~1), and the app records workspaces in long form.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-history-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'workspace'), data = path.join(dir, 'data'), logs = path.join(data, 'publish');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'index.md'), '---\npublish: true\n---\nHello');
  fs.mkdirSync(logs, { recursive: true });
  const legacy = (workspace, target, id, keys) => {
    fs.writeFileSync(path.join(logs, `log-${hash([workspace, target.kind])}.json`), JSON.stringify({
      entries: [{ target, deployment: { id, url: 'https://site.example', keys }, files: [] }],
    }));
  };
  return { dir, root, data, logs, legacy };
}

for (const kind of ['cloudflare', 'vercel']) {
  test(`${kind} reconciles a deployment committed before the response was lost`, async t => {
    const { root, data, logs } = fixture(t);
    const cf = kind === 'cloudflare';
    const target = cf ? { kind, account: 'account', project: 'project' } : { kind, project: 'project', team: 'team' };
    const cfPath = '/client/v4/accounts/account/pages/projects/project/deployments';
    let remote, recorded, creations = 0, visible = false, failDelete = true, rejectCreate = false;
    const deletes = [];
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const url = new URL(req.url, 'http://localhost');
      const send = value => res.end(JSON.stringify(value));
      if (req.method === 'POST' && [cfPath, '/v13/deployments'].includes(url.pathname)) {
        if (rejectCreate) { res.statusCode = 400; return send({}); }
        creations++;
        const file = fs.readdirSync(logs).find(name => name.startsWith('log-'));
        recorded = JSON.parse(fs.readFileSync(path.join(logs, file))).entries.at(-1);
        const marker = cf ? /name="commit_message"\r\n\r\n([^\r\n]+)/.exec(body)?.[1] : JSON.parse(body).meta?.neuronPublish;
        remote = cf
          ? { id: 'deployment-id', deployment_trigger: { metadata: { branch: 'neuron-publish', commit_message: marker } } }
          : { uid: 'deployment-id', meta: { neuronPublish: marker } };
        req.socket.destroy();
      } else if (req.method === 'GET' && url.pathname === cfPath) {
        // The first page contains another deployment. Reconciliation must follow pagination.
        send(url.searchParams.get('page') === '2'
          ? { success: true, result: visible ? [remote] : [], result_info: { total_pages: 2 } }
          : { success: true, result: [{ id: 'unrelated' }], result_info: { total_pages: 2 } });
      } else if (req.method === 'GET' && url.pathname === '/v7/deployments') {
        assert.equal(url.searchParams.get('teamId'), 'team');
        assert.equal(url.searchParams.get('projectId'), 'project');
        send(url.searchParams.has('until')
          ? { deployments: visible ? [remote] : [], pagination: { next: null } }
          : { deployments: [{ uid: 'unrelated', meta: { neuronPublish: 'other' } }], pagination: { next: 123 } });
      } else if (req.method === 'DELETE') {
        deletes.push(url.pathname.split('/').at(-1));
        if (failDelete) { res.statusCode = 500; return send({}); }
        remote = null;
        send({ success: true });
      } else if (url.pathname.endsWith('/upload-token')) send({ success: true, result: { jwt: 'upload-token' } });
      else if (url.pathname.endsWith('/check-missing')) send({ success: true, result: [] });
      else send({ success: true });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const adapter = (target, token) => createTarget(target, token, `http://127.0.0.1:${server.address().port}`);
    const service = new PublishService(data, codec, adapter);
    service.save(target);
    service.saveToken(kind, 'fake-token');
    await assert.rejects(service.publish(root, kind, service.preview(root, kind, false).hash), /failed/);
    assert.equal(recorded.deployment.attempt, recorded.ref, 'the attempt is durable before the provider sees it');

    const restarted = new PublishService(data, codec, adapter);
    const [unresolved] = restarted.deployments(root).deployments;
    assert.equal(unresolved.unresolved, true);
    assert.throws(() => restarted.preview(root, kind, false), /unresolved/i);
    await assert.rejects(restarted.unpublish(root, kind, unresolved.ref), /could not find/i);
    assert.deepEqual(deletes, []);
    assert.equal(restarted.deployments(root).deployments.length, 1);
    visible = true;
    await assert.rejects(restarted.unpublish(root, kind, unresolved.ref), /failed/);
    assert.deepEqual(deletes, ['deployment-id']);
    assert.equal(restarted.deployments(root).deployments.length, 1);
    failDelete = false;
    await restarted.unpublish(root, kind, unresolved.ref);
    assert.deepEqual(deletes, ['deployment-id', 'deployment-id']);
    assert.equal(remote, null);
    assert.equal(creations, 1);
    assert.equal(restarted.deployments(root).deployments.length, 0);
    rejectCreate = true;
    await assert.rejects(restarted.publish(root, kind, restarted.preview(root, kind, false).hash), /failed/);
    const [rejected] = restarted.deployments(root).deployments;
    assert.equal(rejected.unresolved, undefined, 'an explicit rejection permits a retry');
    await restarted.unpublish(root, kind, rejected.ref);
    assert.equal(restarted.deployments(root).deployments.length, 0);
  });
}

test('S3 cleanup requires credentials bound to the recorded endpoint and bucket', async t => {
  const { root, data, logs, legacy } = fixture(t);
  legacy(root, bucket, 'a'.repeat(32), ['site/index.html']);
  const calls = [];
  const adapter = (target, token) => ({
    async testConnection() { calls.push([target.endpoint, token()]); },
    async unpublish() { calls.push([target.endpoint, token()]); },
    close() {},
  });
  const service = new PublishService(data, codec, adapter);
  service.save(bucket);
  // An existing unbound credential may belong to any server.
  const envelope = { v: 1, enc: Buffer.from('wrapped:' + credentials('unbound')).toString('base64') };
  fs.writeFileSync(path.join(logs, 'tokens.json'), JSON.stringify({ s3: envelope }));
  await assert.rejects(service.test('s3'), /matching S3 credentials/i);
  service.save(alternate);
  assert.throws(() => service.saveToken('s3', credentials('old'), bucket), /target changed/i);
  service.saveToken('s3', credentials('new'), alternate);
  await service.test('s3');
  const [old] = service.deployments(root).deployments;
  await assert.rejects(service.unpublish(root, 's3', old.ref), /matching S3 credentials/i);
  assert.deepEqual(calls, [[alternate.endpoint, credentials('new')]]);
  assert.equal(service.deployments(root).deployments.length, 1);
  await service.unpublish(root, 's3', old.ref, credentials('old'));
  assert.deepEqual(calls.at(-1), [bucket.endpoint, credentials('old')]);
  await service.test('s3');
  assert.deepEqual(calls.at(-1), [alternate.endpoint, credentials('new')]);
});

test('canonical history finds legacy deployments through an alias and survives offline cleanup', async t => {
  const { dir, root, data, legacy } = fixture(t);
  const alias = path.join(dir, 'alias'), unknowable = path.join(dir, 'previous-name');
  fs.symlinkSync(root, alias, 'junction');
  legacy(root, site, 'legacy-id', ['index.html']);
  legacy(unknowable, site, 'older-id', ['index.html']);
  const removed = [];
  const adapter = () => ({
    async publish() { return { id: 'new-id', url: 'https://new.example', keys: ['index.html'] }; },
    async unpublish({ id }) { removed.push(id); },
    close() {},
  });
  const service = new PublishService(data, codec, adapter);
  service.save(site);
  const [old] = service.deployments(alias).deployments;
  assert.equal(old?.url, 'https://site.example/');
  const current = await service.publish(alias, 'netlify', service.preview(alias, 'netlify', false).hash);
  assert.equal(service.deployments(root).deployments.length, 2);
  fs.renameSync(root, path.join(dir, 'offline'));
  const restarted = new PublishService(data, codec, adapter);
  assert.equal(restarted.deployments(alias).deployments.length, 2);
  await restarted.unpublish(alias, 'netlify', old.ref);
  await restarted.unpublish(root, 'netlify', current.ref);
  const [unlinked] = restarted.deployments(null).deployments;
  await restarted.unpublish(null, 'netlify', unlinked.ref);
  assert.deepEqual(removed, ['legacy-id', 'new-id', 'older-id']);
});

test('legacy S3 cleanup protects shared keys across workspace logs and target spellings', async t => {
  const { dir, root, data, legacy } = fixture(t);
  const other = path.join(dir, 'other-workspace');
  legacy(root, bucket, 'a'.repeat(32), ['site/index.html', 'site/obsolete.html']);
  legacy(root, site, 'other-provider', ['index.html']);
  legacy(other, { ...bucket, endpoint: 'https://OLD.example:443/', region: 'us-east-1', publicBase: 'https://other.example' }, 'b'.repeat(32), ['site/index.html']);
  const removed = [];
  const service = new PublishService(data, codec, () => ({ async unpublish({ keys }) { removed.push(keys); }, close() {} }));
  service.save(bucket);
  service.saveToken('s3', credentials('old'), bucket);
  const old = service.deployments(root).deployments.find(d => d.kind === 's3');
  await service.unpublish(root, 's3', old.ref);
  assert.deepEqual(removed, [['site/obsolete.html']]);
  assert.equal(service.deployments(other).deployments.length, 1);
});

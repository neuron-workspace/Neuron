import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish/targets.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-target-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { createTarget } = createRequire(import.meta.url)('../.publish-target-test.cjs');
fs.rmSync(moduleFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-target-'));
const bytes = Buffer.from('hello');
fs.writeFileSync(path.join(dir, 'index.html'), bytes);
const sha1 = createHash('sha1').update(bytes).digest('hex');
const preview = { directory: dir, errors: [], strippedLinks: [], files: [{ path: 'index.html', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] };
const requests = [];
let fail = false, failUploads = false, failFinalize = false, deleted = false, responseFault = '';
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (responseFault === 'oversized') {
      res.setHeader('content-length', 3_000_000);
      res.write('x'.repeat(2_000_000));
      return;
    }
    if (responseFault === 'truncated') {
      res.setHeader('content-length', 100);
      res.write('{', () => res.destroy());
      return;
    }
    if (fail) { res.statusCode = 401; res.end(JSON.stringify({ error: 'secret-token' })); return; }
    if (failUploads && req.method === 'PUT') { res.statusCode = 500; res.end('{}'); return; }
    if (failFinalize && (req.url === '/client/v4/pages/assets/upsert-hashes' || req.url?.startsWith('/v13/deployments?'))) { res.statusCode = 500; res.end('{}'); return; }
    if (deleted && req.method === 'DELETE') { res.statusCode = 404; res.end(); return; }
    if (req.url?.endsWith('/upload-token')) res.end(JSON.stringify({ success: true, result: { jwt: 'upload-jwt' } }));
    else if (req.url === '/client/v4/pages/assets/check-missing') res.end(JSON.stringify({ success: true, result: JSON.parse(body).hashes }));
    else if (req.url === '/client/v4/accounts/account/pages/projects/project/deployments' && req.method === 'POST') res.end(JSON.stringify({ success: true, result: { id: 'cf-deploy', url: 'https://cf.example' } }));
    else if (req.url?.startsWith('/client/v4/')) res.end(JSON.stringify({ success: true }));
    else if (req.url === '/api/v1/sites/site/deploys') res.end(JSON.stringify({ id: 'deploy', ssl_url: 'https://production.example', required: [sha1], state: 'uploading' }));
    else if (req.url === '/api/v1/sites/site/deploys/deploy' && req.method === 'GET') res.end(JSON.stringify({ deploy_ssl_url: 'https://netlify.example', state: 'ready' }));
    else if (req.url === '/v13/deployments?teamId=team&forceNew=1') res.end(JSON.stringify({ id: 'vercel-deploy', url: 'vercel.example', readyState: 'BUILDING' }));
    else if (req.url === '/v13/deployments/vercel-deploy?teamId=team' && req.method === 'GET') res.end(JSON.stringify({ url: 'vercel.example', readyState: 'READY' }));
    else res.end('{}');
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  assert.throws(() => createTarget({ kind: 'netlify', site: 'site' }, () => 'x', 'https://example.com'), /test origin/);
  const netlify = createTarget({ kind: 'netlify', site: 'site' }, () => 'netlify-token', origin);
  await netlify.testConnection();
  assert.equal(requests.pop().url, '/api/v1/sites/site');
  const deploy = await netlify.publish(preview);
  assert.deepEqual(deploy, { id: 'deploy', url: 'https://netlify.example', keys: ['index.html'] });
  assert.deepEqual(JSON.parse(requests[0].body), { files: { '/index.html': sha1 }, draft: true });
  assert.equal(requests[1].url, '/api/v1/deploys/deploy/files/index.html');
  assert.deepEqual(requests[1].body, bytes);
  await netlify.unpublish(deploy);
  assert.equal(requests[2].method, 'GET', 'waits until the draft URL is ready');
  assert.equal(requests[3].method, 'DELETE');
  assert.equal(requests[3].url, '/api/v1/sites/site/deploys/deploy');
  deleted = true;
  await netlify.unpublish(deploy);
  deleted = false;
  // The deploy is reported before any upload, and again when an upload fails midway.
  failUploads = true;
  const reports = [];
  await assert.rejects(netlify.publish(preview, d => reports.push(d)), /failed/);
  failUploads = false;
  assert.deepEqual(reports, [{ id: 'deploy', url: '', keys: [] }]);
  requests.length = 0;
  const before = requests.length;
  await assert.rejects(netlify.publish({ ...preview, errors: ['secret'] }), /preview/);
  fs.writeFileSync(path.join(dir, 'index.html'), 'changed');
  await assert.rejects(netlify.publish(preview), /changed/);
  assert.equal(requests.length, before);
  const secret = Buffer.from('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  fs.writeFileSync(path.join(dir, 'index.html'), secret);
  const secretPreview = { ...preview, files: [{ path: 'index.html', size: secret.length, sha256: createHash('sha256').update(secret).digest('hex') }] };
  await assert.rejects(netlify.publish(secretPreview), /secret/);
  assert.equal(requests.length, before);
  fs.writeFileSync(path.join(dir, 'index.html'), bytes);
  fail = true;
  await assert.rejects(netlify.publish(preview), error => error.message === 'Publish request failed.');
  fail = false;
  for (responseFault of ['oversized', 'truncated']) {
    let deadline;
    const timeout = new Promise((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('Publish request did not settle.')), 4000);
    });
    try {
      await assert.rejects(Promise.race([netlify.testConnection(), timeout]), /^Error: Publish request failed\.$/, responseFault);
    } finally { clearTimeout(deadline); }
  }
  responseFault = '';
  await netlify.testConnection();
  netlify.close();
  const vercelStart = requests.length;
  const vercel = createTarget({ kind: 'vercel', project: 'project', team: 'team' }, () => 'vercel-token', origin);
  await vercel.testConnection();
  assert.equal(requests.pop().url, '/v9/projects/project?teamId=team');
  const v = await vercel.publish(preview);
  assert.deepEqual(v, { id: 'vercel-deploy', url: 'https://vercel.example', keys: [sha1] });
  assert.equal(requests[vercelStart].url, '/v2/now/files?teamId=team');
  assert.deepEqual(requests[vercelStart].body, bytes);
  assert.deepEqual(JSON.parse(requests[vercelStart + 1].body).files, [{ file: 'index.html', sha: sha1, size: bytes.length }]);
  assert.equal(JSON.parse(requests[vercelStart + 1].body).target, undefined);
  await vercel.unpublish(v);
  assert.equal(requests.at(-1).url, '/v13/deployments/vercel-deploy?teamId=team');
  assert.ok(requests.slice(0, vercelStart).every(r => r.auth === 'Bearer netlify-token'));
  assert.ok(requests.slice(vercelStart).every(r => r.auth === 'Bearer vercel-token'));
  failFinalize = true;
  const vercelProgress = [];
  await assert.rejects(vercel.publish(preview, entry => vercelProgress.push(entry)), /failed/);
  assert.deepEqual(vercelProgress, [{ id: '', url: '', keys: [sha1] }, { id: '', url: '', keys: [sha1], attempt: JSON.parse(requests.at(-1).body).meta.neuronPublish }], 'records the uploaded file and attempt before creating the deployment');
  failFinalize = false;
  vercel.close();
  const start = requests.length;
  const cloudflare = createTarget({ kind: 'cloudflare', account: 'account', project: 'project' }, () => 'cf-token', origin);
  await cloudflare.testConnection();
  assert.equal(requests.pop().url, '/client/v4/accounts/account/pages/projects/project');
  const cf = await cloudflare.publish(preview);
  assert.deepEqual(cf, { id: 'cf-deploy', url: 'https://cf.example', keys: ['a2b82584e50075886b08927390f2f573'] });
  assert.equal(requests[start].auth, 'Bearer cf-token');
  assert.equal(requests[start + 1].auth, 'Bearer upload-jwt');
  const asset = JSON.parse(requests[start + 2].body)[0];
  assert.equal(Buffer.from(asset.value, 'base64').toString(), 'hello');
  assert.equal(asset.key, 'a2b82584e50075886b08927390f2f573');
  assert.match(requests[start + 4].body.toString(), new RegExp(asset.key));
  assert.match(requests[start + 4].body.toString(), /name="branch"\r\n\r\nneuron-publish/);
  assert.equal(requests[start + 4].auth, 'Bearer cf-token');
  await cloudflare.unpublish(cf);
  assert.equal(requests.at(-1).url, '/client/v4/accounts/account/pages/projects/project/deployments/cf-deploy?force=true');
  failFinalize = true;
  const cfProgress = [];
  await assert.rejects(cloudflare.publish(preview, entry => cfProgress.push(entry)), /failed/);
  assert.deepEqual(cfProgress, [{ id: '', url: '', keys: [asset.key] }], 'records uploaded assets even if hash registration fails');
  cloudflare.close();
} finally {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  fs.rmSync(dir, { recursive: true, force: true });
}

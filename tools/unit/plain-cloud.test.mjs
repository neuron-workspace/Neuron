import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { build } from 'esbuild';
import { startFakePlainDrive } from './helpers/fake-plain-drive.mjs';

const bundle = await build({ stdin: { contents: `
  export * from './src/main/sync/plain-cloud-client';
  export * from './src/main/sync/plain-cloud-target';
  export * from './src/main/sync/plain-mirror';
  export * from './src/main/sync/plain-cloud-runner';
  export * from './src/main/recentRepos';
  export { tokenStoreFor } from './src/main/sync/store-setup';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', write: false });
const { cloudFiles, parsePlainCloudTarget, parsePlainCloudConnect, mirrorPlainFiles, plainCloudProvider, PlainCloudRunner, folderKey, tokenStoreFor, plainCloudTokenKey } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const graphId = '00000000-0000-0000-0000-000000000012';
const provider = (kind) => ({ kind, clientId: kind === 'graph' ? graphId : kind === 'drive' ? '1234-abcd.apps.googleusercontent.com' : 'dropbox123456' });
const singleAttempt = { retry: { attempts: 1 } };
const bodyOf = async (req) => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); };
const json = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
const bytes = (s) => Buffer.from(s);
const shutdown = [];
after(async () => { for (const stop of shutdown) await stop(); });
async function localServer(handle) {
  const errors = [];
  const server = createServer((req, res) => void handle(req, res).catch((error) => { errors.push(error); res.writeHead(500).end(); }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  shutdown.push(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); assert.deepEqual(errors, []); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('cloud targets are scoped to a folder and to the selected OAuth provider', () => {
  assert.deepEqual(parsePlainCloudTarget({ provider: provider('dropbox'), folder: '/Team/Wiki/' }), { provider: provider('dropbox'), folder: 'Team/Wiki' });
  assert.equal(parsePlainCloudTarget({ provider: provider('drive'), folder: 'https://drive.google.com/drive/u/1/folders/FolderABCD1?usp=sharing' }).folder, 'FolderABCD1');
  assert.throws(() => parsePlainCloudTarget({ provider: provider('dropbox'), folder: '../private' }));
  assert.throws(() => parsePlainCloudTarget({ provider: { ...provider('graph'), apiOrigin: 'http://127.0.0.1:4040' }, folder: 'Notes' }));
  assert.equal(plainCloudProvider(provider('dropbox')).loopbackPort, 43839);
  assert.deepEqual(plainCloudProvider(provider('drive')).scopes, ['https://www.googleapis.com/auth/drive.readonly']);
  const drive = { provider: provider('drive'), folder: 'FolderABCD1' };
  assert.deepEqual(parsePlainCloudTarget(drive), drive);
  assert.deepEqual(parsePlainCloudTarget(drive, true), drive);
  assert.deepEqual(parsePlainCloudTarget({ ...drive, driveWrite: true }, true), drive);
  assert.deepEqual(parsePlainCloudConnect({ ...drive, driveClientSecret: 'test-example' }), {
    target: drive, driveClientSecret: 'test-example',
  });
  assert.throws(() => parsePlainCloudTarget({ ...drive, driveClientSecret: 'test-example' }, true));
  assert.throws(() => parsePlainCloudConnect({ provider: provider('dropbox'), folder: 'Team', driveClientSecret: 'test-example' }));
});

test('Dropbox uses actual nested paths, file bytes and revisions with strict create and replacement', async () => {
  let file = bytes('initial'), version = 1;
  const rev = () => version.toString(16).padStart(12, '0');
  const calls = [];
  const origin = await localServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer access');
    const body = await bodyOf(req);
    if (req.url === '/2/files/get_metadata') return json(res, 200, { '.tag': 'folder', id: 'id:workspace' });
    if (req.url === '/2/files/list_folder') {
      assert.equal(JSON.parse(body).path, '/Shared/Project/Notes');
      return json(res, 200, { entries: [{ '.tag': 'file', name: 'café.md' }], has_more: true, cursor: 'next' });
    }
    if (req.url === '/2/files/list_folder/continue') return json(res, 200, { entries: [{ '.tag': 'folder', name: 'More' }], has_more: false });
    const args = JSON.parse(req.headers['dropbox-api-arg']);
    assert.equal(args.path, '/Shared/Project/Notes/café.md');
    assert.match(req.headers['dropbox-api-arg'], /\\u00e9/);
    if (req.url.endsWith('/download')) return res.writeHead(200, { 'Dropbox-API-Result': JSON.stringify({ rev: rev() }) }).end(file);
    calls.push(args);
    if (args.mode.update !== rev()) return json(res, 409, { error_summary: 'path/conflict/file' });
    file = body;
    version++;
    return json(res, 200, { rev: rev() });
  });
  const client = cloudFiles({ ...provider('dropbox'), apiOrigin: origin, contentOrigin: origin }, 'Shared/Project', async () => 'access', singleAttempt);
  try {
    assert.equal(await client.open(), 'id:workspace');
    assert.deepEqual(await client.propfind('Notes'), [{ path: 'Notes/café.md', collection: false }, { path: 'Notes/More', collection: true }]);
    const tag = (await client.get('Notes/café.md', 100)).etag;
    assert.equal(await client.put('Notes/café.md', bytes('duplicate'), { ifNoneMatch: '*' }), false);
    assert.equal(await client.put('Notes/café.md', bytes('new edit'), { ifMatch: tag }), true);
    assert.equal(await client.put('Notes/café.md', bytes('old edit'), { ifMatch: tag }), false);
    assert.equal(file.toString(), 'new edit');
    assert.equal(calls[0].mode, 'add');
    assert.deepEqual(calls[1].mode, { '.tag': 'update', update: '000000000001' });
    assert.ok(calls.every(({ autorename, strict_conflict }) => !autorename && strict_conflict));
  } finally { client.close(); }
});

test('OneDrive validates stale content writes before sync and sends no token to a download URL', async () => {
  let ignoreCondition = false;
  let content = null, version = 0, readWithoutToken = false;
  const origin = await localServer(async (req, res) => {
    if (req.url === '/download?auth=test') {
      readWithoutToken ||= req.headers.authorization === undefined;
      return res.end(content);
    }
    assert.equal(req.headers.authorization, 'Bearer access');
    if (req.url === '/v1.0/me/drive/root:/Project:') return json(res, 200, { id: 'root', folder: {}, parentReference: { driveId: 'drive' } });
    assert.match(req.url, /^\/v1\.0\/drives\/drive\/items\/root:\/\.neuron-sync-probe-/);
    const tag = `"${version}"`;
    if (req.method === 'PUT') {
      const incoming = await bodyOf(req);
      if (req.headers['if-none-match'] === '*' && content || !ignoreCondition && req.headers['if-match'] && req.headers['if-match'] !== tag) return res.writeHead(412).end();
      content = incoming;
      version++;
      return json(res, 200, {});
    }
    if (req.method === 'DELETE') { assert.equal(req.headers['if-match'], tag); content = null; return res.writeHead(204).end(); }
    if (req.url.includes('/content')) return res.writeHead(302, { Location: `${origin}/download?auth=test` }).end();
    return json(res, content ? 200 : 404, { id: 'scratch', file: {}, eTag: tag });
  });
  const client = cloudFiles({ ...provider('graph'), apiOrigin: origin }, 'Project', async () => 'access', singleAttempt);
  try {
    assert.equal(await client.open(), '["drive","root"]');
    await client.probe();
    assert.equal(readWithoutToken, true);
    assert.equal(content, null);
    ignoreCondition = true;
    await assert.rejects(() => client.probe(), /did not enforce conditional uploads/);
    assert.equal(content, null);
  } finally { client.close(); }
});

test('Google Drive imports a selected folder, skips online-only docs and refuses duplicate file names', async () => {
  let duplicate = false, unstable = false;
  const folder = 'folder001122';
  const origin = await localServer(async (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, 'Bearer access');
    const url = new URL(req.url, origin);
    const mimeType = 'application/vnd.google-apps.folder';
    if (url.pathname.endsWith(`/${folder}`)) return json(res, 200, { id: folder, mimeType, trashed: false });
    if (url.pathname.endsWith('/file')) {
      if (url.searchParams.get('alt') === 'media') return res.end('readable text');
      return json(res, 200, { id: 'file', name: 'Readme.md', parents: [folder], version: unstable ? '11' : '10', trashed: false });
    }
    assert.equal(url.searchParams.get('q'), `'${folder}' in parents and trashed = false`);
    const file = { id: 'file', name: 'Readme.md', version: '10', mimeType: 'text/markdown' };
    return json(res, 200, { files: [file, { id: 'doc', name: 'Online doc', version: '1', mimeType: 'application/vnd.google-apps.document' }, ...(duplicate ? [{ ...file, id: 'different' }] : [])] });
  });
  const client = cloudFiles({ ...provider('drive'), apiOrigin: origin }, folder, async () => 'access', singleAttempt);
  try {
    assert.equal(await client.open(), folder);
    assert.deepEqual(await client.propfind(''), [{ path: 'Readme.md', collection: false }]);
    assert.equal((await client.get('Readme.md', 100)).bytes.toString(), 'readable text');
    assert.equal(client.put, undefined);
    unstable = true;
    await assert.rejects(() => client.get('Readme.md', 100), /changed while downloading/);
    duplicate = true;
    await client.open();
    await assert.rejects(() => client.propfind(''), /Multiple Google Drive items/);
  } finally { client.close(); }
});

test('legacy Drive write settings cannot create same-name revisions or hide existing duplicates', async t => {
  const fake = await startFakePlainDrive();
  t.after(() => fake.close());
  fake.add('Note.md', 'original');
  fake.add('Note (conflict, Drive, editor).md', 'conflict');
  const config = { ...provider('drive'), apiOrigin: fake.origin };
  const client = cloudFiles(config, fake.root, async () => 'access', { ...singleAttempt, driveWrite: true });
  t.after(() => client.close());
  const disk = filesFixture();
  await client.open();
  const state = await mirrorPlainFiles(client, disk.workspace, {}, 'Reader');
  disk.values.set('Note.md', 'local edit');
  await client.open();
  await mirrorPlainFiles(client, disk.workspace, state, 'Reader');
  assert.deepEqual([...fake.files.values()].map(file => [file.name, file.data.toString()]), [
    ['Note.md', 'original'], ['Note (conflict, Drive, editor).md', 'conflict'],
  ]);
  assert.equal(disk.values.get('Note.md'), 'local edit');
  fake.add('Note.md', 'old revision');
  await client.open();
  await assert.rejects(client.propfind(''), /Multiple Google Drive items are named Note\.md/);
  assert.ok(fake.requests.every(request => request.method === 'GET'));
});

test('a running cloud connection rejects a replaced workspace root before opening the remote', async t => {
  const fake = await startFakePlainDrive();
  t.after(() => fake.close());
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-cloud-root-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'root'), alias = path.join(scratch, 'alias'), other = path.join(scratch, 'other');
  fs.mkdirSync(root); fs.mkdirSync(other);
  fs.symlinkSync(root, alias, 'junction');
  const userData = path.join(scratch, 'user');
  const codec = { available: true, encrypt: value => Buffer.from(value), decrypt: value => value.toString() };
  const config = { kind: 'plain-cloud', connection: randomUUID(), folderId: fake.root, label: 'device',
    target: { provider: { ...provider('drive'), apiOrigin: fake.origin }, folder: fake.root } };
  await tokenStoreFor(userData, codec, plainCloudTokenKey(config.connection), config.target.provider).set({ accessToken: 'access', tokenType: 'Bearer' });
  const deps = { root: alias, journal: {}, queue: (_key, task) => task(), trash: async () => {} };
  const runner = new PlainCloudRunner({ userData, codec }, config, folderKey(alias), deps);
  await runner.run();
  fs.unlinkSync(alias);
  fs.symlinkSync(other, alias, 'junction');
  fake.add('incoming.md', 'for the authorized workspace');
  await runner.run(); // All I/O continues to use the authorized canonical folder.
  assert.equal(fs.readFileSync(path.join(root, 'incoming.md'), 'utf8'), 'for the authorized workspace');
  assert.equal(fs.existsSync(path.join(other, 'incoming.md')), false);
  fs.renameSync(root, path.join(scratch, 'previous-root'));
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'private.md'), 'different workspace');
  const before = fake.requests.length;
  await assert.rejects(runner.run(), { hardStop: true, message: /workspace folder changed/i });
  assert.equal(fake.requests.length, before);
});

function filesFixture() {
  const values = new Map();
  const sha = async (current) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes(current))).toString('hex');
  const workspace = {
    async list() { return [...values].map(([path, content]) => ({ path, size: bytes(content).length, mtimeMs: 0 })); },
    async read(path) { return values.has(path) ? bytes(values.get(path)) : null; },
    async compareAndWrite(path, expected, value) {
      if ((values.has(path) ? await sha(values.get(path)) : null) !== expected) return false;
      values.set(path, Buffer.from(value).toString()); return true;
    },
  };
  return { values, workspace };
}

test('Google Drive paginates shared folders and checks the downloaded version', async t => {
  const fake = await startFakePlainDrive({ driveId: 'SharedDrive123', pageSize: 1 });
  t.after(() => fake.close());
  const folder = fake.add('Sub', '', fake.root, 'application/vnd.google-apps.folder');
  const note = fake.add('Note.md', 'original', folder);
  fake.add('Another.md', 'second', folder);
  const client = cloudFiles({ ...provider('drive'), apiOrigin: fake.origin }, fake.root, async () => 'access', singleAttempt);
  t.after(() => client.close());
  await client.open();
  assert.deepEqual(await client.propfind(''), [{ path: 'Sub', collection: true }]);
  assert.deepEqual(await client.propfind('Sub'), [
    { path: 'Sub/Note.md', collection: false }, { path: 'Sub/Another.md', collection: false },
  ]);
  assert.equal((await client.get('Sub/Note.md', 100)).bytes.toString(), 'original');
  fake.onDownload = id => { if (id === note) fake.edit(id, 'edited during download'); };
  await assert.rejects(client.get('Sub/Note.md', 100), /changed while downloading/);
});

test('two writers keep both edits and an import keeps local changes without uploading', async () => {
  const remote = new Map([['note.md', { body: 'base', etag: '"1"' }]]);
  let version = 1;
  const reader = {
    async propfind() { return [...remote.keys()].map(path => ({ path, collection: false })); },
    async get(path) { const file = remote.get(path); return file ? { bytes: bytes(file.body), etag: file.etag } : null; },
  };
  const writer = { ...reader, async put(path, body, test) {
    const old = remote.get(path);
    if ('ifMatch' in test ? old?.etag !== test.ifMatch : !!old) return false;
    remote.set(path, { body: Buffer.from(body).toString(), etag: `"${++version}"` }); return true;
  } };
  const a = filesFixture(), b = filesFixture();
  const stateA = await mirrorPlainFiles(writer, a.workspace, {}, 'Alice');
  const stateB = await mirrorPlainFiles(writer, b.workspace, {}, 'Bob');
  a.values.set('note.md', 'Alice edit'); b.values.set('note.md', 'Bob edit');
  await mirrorPlainFiles(writer, a.workspace, stateA, 'Alice');
  await mirrorPlainFiles(writer, b.workspace, stateB, 'Bob');
  assert.equal(b.values.get('note.md'), 'Alice edit');
  const conflict = [...b.values.keys()].find(path => path.startsWith('note (conflict, Bob,'));
  assert.equal(b.values.get(conflict), 'Bob edit');
  assert.equal(remote.get(conflict).body, 'Bob edit');

  const copy = filesFixture();
  let state = await mirrorPlainFiles(reader, copy.workspace, {}, 'Reader');
  copy.values.set('note.md', 'local edit');
  state = await mirrorPlainFiles(reader, copy.workspace, state, 'Reader');
  assert.equal(copy.values.get('note.md'), 'local edit');
  remote.set('note.md', { body: 'remote edit', etag: '"9"' });
  await mirrorPlainFiles(reader, copy.workspace, state, 'Reader');
  assert.equal(copy.values.get('note.md'), 'remote edit');
  assert.ok([...copy.values].some(([path, content]) => path.includes('(conflict, Reader,') && content === 'local edit'));
  assert.ok([...remote.keys()].every(path => !path.includes('Reader')));
  const bad = filesFixture(); bad.values.set('Note.md', 'case collision');
  await assert.rejects(() => mirrorPlainFiles(reader, bad.workspace, {}, 'Reader'), /differ only by case/);
});

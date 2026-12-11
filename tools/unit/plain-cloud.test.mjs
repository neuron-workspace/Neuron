import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { build } from 'esbuild';
import { startFakePlainDrive } from './helpers/fake-plain-drive.mjs';

const bundle = await build({ stdin: { contents: `
  export * from './src/main/sync/plain-cloud-client';
  export * from './src/main/sync/plain-cloud-target';
  export * from './src/main/sync/plain-mirror';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', write: false });
const { cloudFiles, parsePlainCloudTarget, parsePlainCloudConnect, mirrorPlainFiles, plainCloudProvider } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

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
  assert.deepEqual(parsePlainCloudTarget(drive), { ...drive, driveWrite: true });
  assert.deepEqual(parsePlainCloudTarget(drive, true), drive);
  assert.deepEqual(parsePlainCloudTarget({ ...drive, driveWrite: true }, true), { ...drive, driveWrite: true });
  assert.deepEqual(plainCloudProvider(drive.provider, undefined, true).scopes, ['https://www.googleapis.com/auth/drive']);
  assert.deepEqual(parsePlainCloudConnect({ ...drive, driveClientSecret: 'test-example' }), {
    target: { ...drive, driveWrite: true }, driveClientSecret: 'test-example',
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

async function writableDrive(t, options = {}) {
  const fake = await startFakePlainDrive(options);
  const clients = [];
  t.after(async () => { for (const client of clients) client.close(); await fake.close(); });
  function client(attempts = 1) {
    const result = cloudFiles({ ...provider('drive'), apiOrigin: fake.origin }, fake.root, async () => 'access', {
      driveWrite: true, retry: { attempts, sleep: async () => {} },
    });
    clients.push(result);
    return result;
  }
  return { fake, client };
}

function firstTwo() {
  let count = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  return async () => { if (++count === 2) release(); await both; };
}

test('Google Drive mirrors two simultaneous changes and keeps branch paths stable across rescans', { timeout: 10_000 }, async t => {
  const { fake, client } = await writableDrive(t);
  fake.add('Note.md', 'original');
  fake.add('Online', '', fake.root, 'application/vnd.google-apps.document');
  const left = client(), right = client();
  const a = filesFixture(), b = filesFixture();
  const sync = async (remote, disk, previous, label) => {
    await remote.open();
    return mirrorPlainFiles(remote, disk.workspace, previous, label);
  };
  let [pa, pb] = await Promise.all([sync(left, a, {}, 'A'), sync(right, b, {}, 'B')]);
  a.values.set('Note.md', 'edit on A');
  b.values.set('Note.md', 'edit on B');
  fake.beforeCreate = firstTwo();
  [pa, pb] = await Promise.all([sync(left, a, pa, 'A'), sync(right, b, pb, 'B')]);
  fake.beforeCreate = null;
  assert.notEqual(pa['Note.md'].etag, pb['Note.md'].etag);
  const records = [...fake.files.values()].filter(file => file.name === 'Note.md');
  assert.deepEqual(records.map(file => file.data.toString()).sort(), ['edit on A', 'edit on B', 'original']);
  assert.equal(new Set(records.slice(1).map(file => file.properties.neuronDriveBase)).size, 1);

  fake.reverse = true;
  pa = await sync(left, a, pa, 'A');
  pb = await sync(right, b, pb, 'B');
  assert.deepEqual(a.values, b.values);
  assert.deepEqual([...a.values.values()].sort(), ['edit on A', 'edit on B']);
  const copy = [...a.values.keys()].find(path => path.includes('(conflict, Drive,'));
  assert.ok(copy);
  a.values.set('Note.md', 'primary changed again');
  b.values.set(copy, 'conflict copy changed again');
  await Promise.all([sync(left, a, pa, 'A').then(next => { pa = next; }), sync(right, b, pb, 'B').then(next => { pb = next; })]);
  const final = await sync(left, a, pa, 'A');
  await sync(right, b, pb, 'B');
  assert.deepEqual(a.values, new Map([['Note.md', 'primary changed again'], [copy, 'conflict copy changed again']]));
  assert.deepEqual(a.values, b.values);
  const count = fake.files.size;
  await sync(left, a, final, 'A');
  assert.equal(fake.files.size, count);
  assert.ok(fake.requests.every(({ method }) => method === 'GET' || method === 'POST'));
});

test('a Google shared drive merges concurrent folder creation and preserves simultaneous first uploads', { timeout: 10_000 }, async t => {
  const { fake, client } = await writableDrive(t, { driveId: 'SharedDrive123' });
  const left = client(), right = client();
  for (const c of [left, right]) { await c.open(); assert.deepEqual(await c.propfind(''), []); }
  await Promise.all([left.mkcol('Sub'), right.mkcol('Sub')]);
  await Promise.all([
    left.put('Sub/New.md', bytes('one'), { ifNoneMatch: '*' }),
    right.put('Sub/New.md', bytes('two'), { ifNoneMatch: '*' }),
    left.put('Sub/Unique.md', bytes('nested'), { ifNoneMatch: '*' }),
  ]);
  const observer = client();
  await observer.open();
  assert.deepEqual(await observer.propfind(''), [{ path: 'Sub', collection: true }]);
  const entries = await observer.propfind('Sub');
  assert.equal(entries.length, 3);
  const content = await Promise.all(entries.map(({ path }) => observer.get(path, 100)));
  assert.deepEqual(content.map(file => file.bytes.toString()).sort(), ['nested', 'one', 'two']);
  assert.equal(await observer.put('Sub/New.md', bytes('stale'), { ifMatch: '"stale"' }), false);
  assert.equal(await observer.put('Sub/New.md', bytes('already exists'), { ifNoneMatch: '*' }), false);
  assert.equal(fake.files.size, 5);
});

test('Google Drive imports a direct edit of the current revision and preserves the next local edit', async t => {
  const { fake, client } = await writableDrive(t);
  const c = client();
  const disk = filesFixture();
  disk.values.set('Note.md', 'first version');
  await c.open();
  let state = await mirrorPlainFiles(c, disk.workspace, {}, 'Writer');
  const [id] = fake.files.keys();
  fake.edit(id, 'changed in Drive');
  await c.open();
  state = await mirrorPlainFiles(c, disk.workspace, state, 'Writer');
  assert.deepEqual([...disk.values], [['Note.md', 'changed in Drive']]);
  disk.values.set('Note.md', 'changed in Neuron');
  await c.open();
  state = await mirrorPlainFiles(c, disk.workspace, state, 'Writer');
  assert.equal(fake.files.get(id).data.toString(), 'changed in Drive');
  await c.open();
  assert.deepEqual(await c.propfind(''), [{ path: 'Note.md', collection: false }]);
  assert.equal((await c.get('Note.md', 100)).bytes.toString(), 'changed in Neuron');
  fake.edit(id, 'external edit of history');
  await c.open();
  const concurrent = await c.propfind('');
  assert.equal(concurrent.length, 2);
  assert.deepEqual((await Promise.all(concurrent.map(async ({ path }) => (await c.get(path, 100)).bytes.toString()))).sort(),
    ['changed in Neuron', 'external edit of history']);
});

test('Google Drive retries reserved IDs, verifies transfer and supports resumable uploads', async t => {
  const { fake, client } = await writableDrive(t);
  const c = client(2);
  await c.open();
  fake.drops = 1;
  assert.equal(await c.put('Small.md', bytes('small'), { ifNoneMatch: '*' }), true);
  assert.equal(fake.files.size, 1);
  assert.equal(fake.requests.filter(req => req.type === 'multipart').length, 2);
  const large = Buffer.alloc(5 * 1024 * 1024 + 1, 0xb7);
  fake.drops = 1;
  assert.equal(await c.put('Large.bin', large, { ifNoneMatch: '*' }), true);
  assert.equal(fake.files.size, 2);
  assert.deepEqual((await c.get('Large.bin', large.length)).bytes, large);
  assert.equal(fake.requests.filter(req => req.method === 'PUT' && req.path === '/upload/drive/v3/files').length, 2);
  const noRetry = client();
  await noRetry.open();
  fake.drops = 1;
  assert.equal(await noRetry.put('NoReply.md', bytes('committed'), { ifNoneMatch: '*' }), true);
  assert.equal(fake.files.size, 3);
  fake.wrongChecksum = true;
  await assert.rejects(c.put('Unverified.md', bytes('local'), { ifNoneMatch: '*' }), /could not verify/);
  assert.equal(await c.get('Unverified.md', 100), null);
  fake.wrongChecksum = false;
  await c.open();
  await c.propfind('');
  fake.onDownload = id => fake.edit(id, 'changed mid-download');
  await assert.rejects(c.get('Small.md', 100), /changed while downloading/);
  fake.canAdd = false;
  await assert.rejects(c.open(), /permission to add files/);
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

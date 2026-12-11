import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const { build } = await import('esbuild');
const { createRequire } = await import('node:module');
const { outputFiles } = await build({ stdin: { contents: "export * from './src/main/journal'; export * from './src/main/save-file'; export * from './src/main/safe-fs'; export * from './src/main/sync/workspace-io';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const modulePath = path.join(process.cwd(), 'tools', '.dav-workspace-test.cjs');
fs.writeFileSync(modulePath, outputFiles[0].text);
const nodeFs = createRequire(import.meta.url)('node:fs');
const { WriteJournal, createSaveQueue, createWebDavWorkspace, setSafeFsTestHook } = createRequire(import.meta.url)(modulePath);
fs.rmSync(modulePath);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-dav-'));
try {
  const root = path.join(temp, 'workspace'); fs.mkdirSync(root);
  const journal = new WriteJournal(path.join(temp, 'user'));
  const deps = { root, journal, queue: createSaveQueue(), trash: async () => {} };
  const workspace = createWebDavWorkspace(deps, 'device');
  const file = path.join(root, 'note.md');
  const hash = text => createHash('sha256').update(text).digest('hex');
  fs.writeFileSync(file, 'original');
  assert.equal(await workspace.compareAndWrite('note.md', hash('stale base'), Buffer.from('stale')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.equal(await workspace.compareAndWrite('note.md', null, Buffer.from('stale')), false);
  assert.equal(await workspace.compareAndWrite('sub/new.md', null, Buffer.from('new')), true);
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.md'), 'utf8'), 'new');
  await assert.rejects(() => workspace.compareAndWrite('../escape', null, Buffer.from('x')));
} finally { fs.rmSync(temp, { recursive: true, force: true }); }

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, workspace: createWebDavWorkspace({ root, journal: new WriteJournal(path.join(root, '.journal')), queue: createSaveQueue(), trash: async () => {} }, 'device') };
}

test('a file created at the final commit boundary survives an expected-absent download', async t => {
  const { root, workspace } = fixture(t);
  const file = path.join(root, 'note.md');
  setSafeFsTestHook((phase, target) => {
    if (phase === 'after-path-check' && target === file) fs.writeFileSync(file, 'outside create');
  });
  t.after(() => setSafeFsTestHook());
  assert.equal(await workspace.compareAndWrite('note.md', null, Buffer.from('remote')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'outside create');
});

test('an incoming replacement stays beside the live version and retries reuse the conflict', async t => {
  const { root, workspace } = fixture(t);
  const file = path.join(root, 'note.md');
  fs.writeFileSync(file, 'original');
  setSafeFsTestHook((phase, target) => {
    if (phase === 'after-path-check' && target === file) fs.writeFileSync(file, 'late external edit');
  });
  t.after(() => setSafeFsTestHook());
  const expected = createHash('sha256').update('original').digest('hex');
  for (let i = 0; i < 2; i++) assert.equal(await workspace.compareAndWrite('note.md', expected, Buffer.from('remote')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  const [copy] = fs.readdirSync(root).filter(name => name.includes('(conflict, '));
  assert.deepEqual(fs.readdirSync(root).sort(), [copy, 'note.md'].sort());
  assert.equal(fs.readFileSync(path.join(root, copy), 'utf8'), 'remote');
});

test('mirror inventory refuses truncation even when fewer than 20,000 files were walked', async t => {
  const { root, workspace } = fixture(t);
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(path.join(root, 'note.md'), 'local file');
  const { readdir, lstat } = nodeFs.promises;
  const dirStat = await lstat(path.join(root, 'folder'));
  t.after(() => Object.assign(nodeFs.promises, { readdir, lstat }));
  nodeFs.promises.readdir = async p => p === root ? ['note.md', ...Array.from({ length: 20_001 }, (_, i) => `folder${i}`)] : [];
  nodeFs.promises.lstat = async p => path.basename(p).startsWith('folder') ? dirStat : lstat(p);
  await assert.rejects(workspace.list(), /20,000 files and folders/);
});

import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadSync } from './sync-test-helpers.mjs';

const { createWebDavWorkspace } = await loadSync('dav-workspace', ['workspace-io']);
const { build } = await import('esbuild');
const { createRequire } = await import('node:module');
const { outputFiles } = await build({ stdin: { contents: "export * from './src/main/journal'; export * from './src/main/save-file';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const modulePath = path.join(process.cwd(), 'tools', '.dav-workspace-test.cjs');
fs.writeFileSync(modulePath, outputFiles[0].text);
const { WriteJournal, createSaveQueue } = createRequire(import.meta.url)(modulePath);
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
  assert.equal(await workspace.compareAndWrite('note.md', hash('original'), Buffer.from('remote')), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'remote');
  assert.equal(journal.list(root).length, 1);
  assert.equal(await workspace.compareAndWrite('note.md', hash('original'), Buffer.from('stale')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'remote');
  assert.equal(await workspace.compareAndWrite('note.md', null, Buffer.from('stale')), false);
  assert.equal(await workspace.compareAndWrite('sub/new.md', null, Buffer.from('new')), true);
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.md'), 'utf8'), 'new');
  const racingJournal = { ...journal, writeUnattended: async (...args) => {
    const check = args[5]; let calls = 0;
    args[5] = async () => { if (++calls === 2) fs.writeFileSync(file, 'local edit'); await check(); };
    return journal.writeUnattended(...args);
  } };
  const racing = createWebDavWorkspace({ ...deps, journal: racingJournal }, 'device');
  assert.equal(await racing.compareAndWrite('note.md', hash('remote'), Buffer.from('incoming')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'local edit');
  await assert.rejects(() => workspace.compareAndWrite('../escape', null, Buffer.from('x')));
} finally { fs.rmSync(temp, { recursive: true, force: true }); }

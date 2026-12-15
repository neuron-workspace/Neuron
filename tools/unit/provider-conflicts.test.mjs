import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const modulePath = join(repo, 'tools/.provider-conflicts-test.mjs');
const bundle = await build({ entryPoints: [join(repo, 'src/main/sync/provider-conflicts.ts')], bundle: true, platform: 'node', format: 'esm', write: false });
writeFileSync(modulePath, bundle.outputFiles[0].text);
const { providerOriginal, listProviderConflicts, compareProviderConflict, resolveProviderConflict } = await import(pathToFileURL(modulePath));
rmSync(modulePath);
const root = mkdtempSync(join(tmpdir(), 'provider-conflicts-'));
const queue = async (_key, task) => task();
try {
  mkdirSync(join(root, 'nested'));
  for (const [copy, original] of [['Note (1).md', 'Note.md'], ['Note-PC01.md', 'Note.md'], ["Note (Alice's conflicted copy 2026-12-10).md", 'Note.md'], ['nested/Note (2).md', 'nested/Note.md']]) assert.equal(providerOriginal(copy), original);
  assert.equal(providerOriginal('Note (1).txt'), null);
  assert.equal(providerOriginal('Note-draft-PC-01.md', new Set(['Note-draft.md'])), 'Note-draft.md');
  writeFileSync(join(root, 'Note.md'), 'mine');
  writeFileSync(join(root, 'Note (1).md'), 'theirs');
  writeFileSync(join(root, 'Missing (1).md'), 'orphan');
  assert.deepEqual(await listProviderConflicts(root), ['Note (1).md']);
  let view = await compareProviderConflict(root, 'Note (1).md');
  const captures = [];
  const journal = { capturePreImage: (_root, file, operation, options) => { captures.push([file, operation, options.required]); return { status: 'captured' }; } };
  writeFileSync(join(root, 'Note.md'), 'changed');
  await assert.rejects(resolveProviderConflict(root, view.copy, view.original, 'theirs', view.mineHash, view.theirsHash, journal, queue), /changed/);
  assert.equal(readFileSync(join(root, 'Note (1).md'), 'utf8'), 'theirs');
  view = await compareProviderConflict(root, 'Note (1).md');
  await assert.rejects(resolveProviderConflict(root, view.copy, view.original, 'theirs', view.mineHash, view.theirsHash, { capturePreImage: () => ({ status: 'failed' }) }, queue), /journal/);
  assert.equal(readFileSync(join(root, 'Note.md'), 'utf8'), 'changed');
  let count = 0;
  await assert.rejects(resolveProviderConflict(root, view.copy, view.original, 'theirs', view.mineHash, view.theirsHash, { capturePreImage: () => ({ status: ++count === 1 ? 'captured' : 'failed' }) }, queue), /journal/);
  assert.equal(readFileSync(join(root, 'Note.md'), 'utf8'), 'changed');
  assert.equal(readFileSync(join(root, 'Note (1).md'), 'utf8'), 'theirs');
  await resolveProviderConflict(root, view.copy, view.original, 'theirs', view.mineHash, view.theirsHash, journal, queue);
  assert.deepEqual(captures.map((v) => v.slice(1)), [['overwrite', true], ['delete', true]]);
  assert.equal(readFileSync(join(root, 'Note.md'), 'utf8'), 'theirs');
  assert.ok(!readdirSync(root).includes('Note (1).md'));
  for (const choice of ['mine', 'both']) {
    writeFileSync(join(root, 'Note (1).md'), 'other');
    view = await compareProviderConflict(root, 'Note (1).md');
    await resolveProviderConflict(root, view.copy, view.original, choice, view.mineHash, view.theirsHash, journal, queue);
    assert.equal(readFileSync(join(root, 'Note.md'), 'utf8'), 'theirs');
    assert.ok(!readdirSync(root).includes('Note (1).md'));
  }
  assert.equal(readFileSync(join(root, 'Note (kept copy 1).md'), 'utf8'), 'other');
} finally { rmSync(root, { recursive: true, force: true }); }

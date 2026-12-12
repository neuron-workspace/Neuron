import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const dir = fs.mkdtempSync(path.join(tmpdir(), 'neuron-permission-'));
try {
  const bundle = await build({ entryPoints: ['src/main/ipc/workspace-permission.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
  const modulePath = path.join(dir, 'permission.cjs');
  fs.writeFileSync(modulePath, bundle.outputFiles[0].text);
  const { workspaceWritable, isPermissionError } = await import(pathToFileURL(modulePath));
  for (const code of ['EACCES', 'EPERM', 'EROFS']) assert.equal(isPermissionError({ code }), true);
  for (const code of ['ENOENT', 'EBUSY', undefined]) assert.equal(isPermissionError({ code }), false);
  assert.equal(isPermissionError(null), false);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(workspace, 'nested'));
  fs.writeFileSync(path.join(workspace, 'nested', 'note.md'), 'original');
  assert.equal(await workspaceWritable(workspace), true);
  assert.equal(await workspaceWritable(workspace, 'nested/note.md'), true);
  assert.equal(fs.readFileSync(path.join(workspace, 'nested', 'note.md'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(workspace).sort(), ['nested']);
  assert.deepEqual(fs.readdirSync(path.join(workspace, 'nested')), ['note.md']);
  assert.equal(await workspaceWritable(workspace, '../outside'), false);
  assert.equal(await workspaceWritable(path.join(dir, 'missing')), false);
  const originalOpen = fs.promises.open;
  try {
    for (const code of ['EACCES', 'EPERM', 'EROFS']) {
      fs.promises.open = async () => { throw Object.assign(new Error(code), { code }); };
      assert.equal(await workspaceWritable(workspace), false);
    }
  } finally { fs.promises.open = originalOpen; }
  assert.equal(await workspaceWritable(workspace), true);
  console.log('Workspace permission probe and recovery passed.');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

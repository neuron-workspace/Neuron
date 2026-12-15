import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const temp = fs.mkdtempSync(path.join(tmpdir(), 'board-image-'));
const outfile = path.join(temp, 'image.mjs');
try {
  await build({ entryPoints: ['src/main/ipc/board-image-data.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const { importBoardImage, boardImageData, BOARD_IMAGE_LIMIT } = await import(pathToFileURL(outfile));
  const repo = path.join(temp, 'workspace');
  const other = path.join(temp, 'other');
  fs.mkdirSync(repo); fs.mkdirSync(other);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
  for (const invalid of [null, 'file:///a.png', 'data:image/svg+xml,<svg/>', png.slice(0, -16)]) {
    assert.equal(await importBoardImage(repo, invalid), null);
  }
  const imported = await importBoardImage(repo, png);
  assert.match(imported, /^assets\/[a-f0-9-]+\.png$/);
  assert.equal(await boardImageData(repo, imported), png);
  assert.notEqual(await importBoardImage(repo, png), imported);
  try {
    fs.symlinkSync(repo, path.join(other, 'assets'), 'junction');
    assert.equal(await importBoardImage(other, png), null);
  } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
  fs.writeFileSync(path.join(repo, 'image.PNG'), 'image bytes');
  fs.writeFileSync(path.join(repo, 'secret.txt'), 'secret');
  fs.writeFileSync(path.join(other, 'outside.png'), 'outside');
  fs.mkdirSync(path.join(repo, 'folder.png'));
  fs.writeFileSync(path.join(repo, 'large.png'), '');
  fs.truncateSync(path.join(repo, 'large.png'), BOARD_IMAGE_LIMIT + 1);
  assert.equal(await boardImageData(repo, 'image.PNG'), 'data:image/png;base64,' + Buffer.from('image bytes').toString('base64'));
  for (const invalid of [null, '', 'secret.txt', '../other/outside.png', '/outside.png', 'https://example.com/a.png', 'folder.png', 'missing.png', 'large.png', 'a\\b.png', '.git/config.png']) {
    assert.equal(await boardImageData(repo, invalid), null, String(invalid));
  }
  try {
    fs.symlinkSync(path.join(other, 'outside.png'), path.join(repo, 'link.png'));
    assert.equal(await boardImageData(repo, 'link.png'), null);
  } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
} finally { fs.rmSync(temp, { recursive: true, force: true }); }

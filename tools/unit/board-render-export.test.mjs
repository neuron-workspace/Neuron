import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

async function load(entry, name) {
  const outfile = resolve('tools/.' + name + '.tmp.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile });
  const result = await import(pathToFileURL(outfile)); rmSync(outfile); return result;
}
const { exportBounds, exportSize, boardPng, boardPdfPages, loadBoardImage } = await load('src/renderer/features/board/render-export.ts', 'render-export');
const { validPdfExport } = await load('src/main/ipc/board-export-validation.ts', 'pdf-validation');
assert.equal(exportBounds([]), null);
assert.deepEqual(exportBounds([{ x: -20, y: 5, width: 50, height: 20 }, { x: 40, y: -10, width: 10, height: 20 }]), { x: -20, y: -10, width: 70, height: 35 });
for (const bounds of [{ width: 2000000, height: 2000000 }, { width: 1, height: 2000000 }, { width: 5000, height: 4000 }]) {
  const size = exportSize(bounds);
  assert.ok(size.width <= 4096 && size.height <= 4096 && size.width * size.height <= 16000000);
}
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
assert.equal(validPdfExport('board', [png]), true);
for (const [name, pages] of [['../evil', [png]], ['ok', []], ['ok', ['data:image/svg+xml;base64,iVBORw0KGgo=']], ['ok', [png + '" onload="x']], ['ok', Array(101).fill(png)]]) assert.equal(validPdfExport(name, pages), false);
let paths = [], placeholders = [], drawn = 0, translations = [];
globalThis.window = { electronAPI: { boardImageData: async path => { paths.push(path); return png; } } };
globalThis.Image = class { set src(value) { assert.ok(value.startsWith('data:image/png;base64,')); queueMicrotask(() => this.onerror()); } };
const ctx = new Proxy({}, { get(target, prop) {
  if (prop === 'measureText') return s => ({ width: s.length * 7 });
  if (prop === 'fillText') return s => placeholders.push(s);
  if (prop === 'drawImage') return () => drawn++;
  if (prop === 'translate') return (...args) => translations.push(args);
  return () => {};
}, set(target, prop, value) { target[prop] = value; return true; } });
globalThis.document = { createElement: () => ({ getContext: () => ctx, toDataURL: () => png }) };
assert.equal(await loadBoardImage('https://example.com/a.png'), null);
assert.deepEqual(paths, []);
const doc = { format: 'neuron-board', version: 1, objects: [
  { id: 'a', type: 'frame', x: 0, y: 0, width: 100, height: 100, title: 'A', childIds: [] },
  { id: 'b', type: 'frame', x: 200, y: 0, width: 100, height: 100, title: 'B', childIds: [] },
  { id: 'i', type: 'image', x: 1, y: 1, width: 20, height: 20, path: 'missing.png', alt: '' },
], connectors: [], frameOrder: ['b', 'a'] };
await boardPng(doc, new Set(['i']));
assert.deepEqual(paths, ['missing.png']);
assert.equal(drawn, 0);
assert.ok(placeholders.includes('Image'));
globalThis.Image = class { constructor() { this.naturalWidth = 10; this.naturalHeight = 10; } set src(value) { assert.ok(value.startsWith('data:image/png;base64,')); queueMicrotask(() => this.onload()); } };
await boardPng(doc, new Set(['i']));
assert.equal(drawn, 1);
translations = [];
assert.deepEqual(await boardPdfPages(doc), [png, png]);
assert.deepEqual(translations, [[-200, -0], [-0, -0]]);
await assert.rejects(() => boardPdfPages({ ...doc, frameOrder: [] }), /frame/);



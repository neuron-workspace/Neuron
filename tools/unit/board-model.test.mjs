import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const outfile = resolve('tools/.board-model.tmp.mjs');
await build({ entryPoints: ['src/renderer/features/board/model.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
const m = await import(pathToFileURL(outfile));
rmSync(outfile);
const doc = { ...m.emptyBoard(), futureField: { retained: true }, objects: [
  { id: 'f', type: 'frame', x: 0, y: 0, width: 500, height: 500, title: 'Frame', childIds: ['s'] },
  { id: 's', type: 'sticky', x: 2, y: 3, width: 100, height: 100, text: '<script>', fill: '#fff0a6', future: 5 },
  { id: 't', type: 'text', x: 40, y: 40, width: 100, height: 100, text: 'Text', fontSize: 20, color: '#222222' },
], frameOrder: ['f'], connectors: [
  { id: 'c', from: { objectId: 's', side: 'right' }, to: { objectId: 't', side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333' },
] };
const parse = value => m.parseBoard(JSON.stringify(value));
assert.deepEqual(parse(doc).doc, doc);
assert.deepEqual(m.parseBoard(m.serializeBoard(doc)).doc, doc);
assert.ok(m.serializeBoard(doc).endsWith('\n'));
assert.ok(m.parseBoard('{').error);
assert.ok(parse({ ...doc, version: 3 }).error);
const v1 = { ...doc, version: 1 };
assert.deepEqual(parse(v1).doc, v1);
assert.equal(JSON.parse(m.serializeBoard(v1)).version, 2);
assert.ok(parse({ ...doc, version: 2 }).doc);
assert.ok(parse({ ...doc, version: 2, connectors: [{ ...doc.connectors[0], routing: ['curved'] }] }).error);
assert.ok(parse({ ...doc, version: 2, connectors: [{ ...doc.connectors[0], dashed: 'yes' }] }).error);
assert.ok(parse({ ...doc, version: 1, connectors: [{ ...doc.connectors[0], routing: { future: true } }] }).doc);
assert.ok(parse({ ...doc, objects: [...doc.objects, doc.objects[0]] }).error);
assert.ok(parse({ ...doc, objects: [{ ...doc.objects[0], childIds: ['missing'] }, ...doc.objects.slice(1)] }).error);
assert.ok(parse({ ...doc, connectors: [{ ...doc.connectors[0], to: { objectId: 'f', side: 'left' } }] }).error);
assert.ok(parse({ ...doc, frameOrder: [] }).error);
assert.ok(parse({ ...doc, objects: [{ ...doc.objects[0], width: 0 }, ...doc.objects.slice(1)] }).error);
const thread = { id: 'review', objectId: 's', resolved: false, comments: [{ text: '<b>Plain text</b>', createdAt: 1720000000000, future: true }] };
const withComments = { ...doc, commentThreads: [thread] };
assert.deepEqual(m.parseBoard(m.serializeBoard(withComments)).doc, withComments);
assert.deepEqual(parse(m.deleteBoardObjects(withComments, new Set(['s']))).doc.commentThreads, [thread]);
assert.equal(m.copyBoardSelection(withComments, new Set(['s'])).commentThreads, undefined);
for (const commentThreads of [null, [thread, thread], [{ ...thread, id: 's' }], [{ ...thread, objectId: 1 }], [{ ...thread, resolved: 'yes' }], [{ ...thread, comments: [] }], [{ ...thread, comments: Array(51).fill(thread.comments[0]) }], [{ ...thread, comments: [{ text: ' ', createdAt: 0 }] }], [{ ...thread, comments: [{ text: 'x'.repeat(4001), createdAt: 0 }] }], [{ ...thread, comments: [{ text: 'x', createdAt: Number.MAX_SAFE_INTEGER }] }], Array(251).fill(thread)]) {
  assert.ok(parse({ ...doc, commentThreads }).error);
}
for (const path of ['../x.png', '/x.png', 'https://x/y.png', 'file:x.png', 'assets\\x.png', 'x.svg?x']) assert.equal(m.isBoardImagePath(path), false);
assert.equal(m.isBoardImagePath('assets/picture.svg'), true);
assert.ok(m.parseBoard(' '.repeat(25 * 1024 * 1024 + 1)).error);
const moved = m.moveBoardObjects(doc, new Set(['f', 's']), 10, 20);
assert.equal(moved.objects[1].x, 12);
assert.equal(moved.objects[1].y, 23);
assert.deepEqual(moved.connectors, doc.connectors);
const deleted = m.deleteBoardObjects(doc, new Set(['s']));
assert.deepEqual(deleted.connectors, []);
assert.deepEqual(deleted.objects[0].childIds, []);
const deletedFrame = m.deleteBoardObjects(doc, new Set(['f']));
assert.ok(deletedFrame.objects.some(item => item.id === 's'));
assert.deepEqual(deletedFrame.frameOrder, []);
console.log('board model tests passed');
const reassigned = m.setFrameMembers(doc, 'f', new Set(['t']), true);
assert.deepEqual(reassigned.objects[0].childIds, ['s', 't']);
assert.deepEqual(m.setFrameMembers(reassigned, 'f', new Set(['s']), false).objects[0].childIds, ['t']);
assert.deepEqual(m.copyBoardSelection(doc, new Set(['f'])).objects.map(o => o.id), ['f', 's']);
const fragment = m.copyBoardSelection(doc, new Set(['f', 's', 't']));
let nextId = 0;
const pasted = m.pasteBoardSelection(doc, fragment, () => `new-${++nextId}`);
assert.equal(pasted.doc.objects.length, 6);
assert.deepEqual(pasted.doc.objects[3].childIds, ['new-2']);
assert.equal(pasted.doc.connectors[1].from.objectId, 'new-2');
assert.equal(pasted.doc.connectors[1].to.objectId, 'new-3');
assert.ok(m.parseBoard(m.serializeBoard(pasted.doc)).doc);

const stroke = { id: 'stroke', type: 'stroke', x: 0, y: 0, width: 10, height: 10, tool: 'pen', color: '#222222', strokeWidth: 3, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] };
assert.ok(parse({ ...doc, objects: [...doc.objects, stroke] }).doc);
assert.ok(parse({ ...v1, objects: [...v1.objects, stroke] }).error);
for (const invalid of [{ points: [] }, { points: [{ x: 2, y: 0 }] }, { points: Array(5001).fill({ x: 0, y: 0 }) }, { strokeWidth: 0 }, { tool: 'brush' }]) assert.ok(parse({ ...doc, objects: [...doc.objects, { ...stroke, ...invalid }] }).error);
assert.equal(m.deleteBoardObjects({ ...doc, objects: [...doc.objects, stroke] }, new Set(['stroke'])).objects.length, doc.objects.length);

const drawingFile = resolve('tools/.board-drawing.tmp.mjs');
await build({ entryPoints: ['src/renderer/features/board/board-drawing.tsx'], bundle: true, platform: 'node', format: 'esm', outfile: drawingFile });
const drawing = await import(pathToFileURL(drawingFile));
rmSync(drawingFile);
for (const tool of ['pen', 'highlighter']) {
  const drawn = drawing.makeStroke('drawn', tool, [{ x: -20, y: 30 }, { x: 40, y: 80 }]);
  assert.deepEqual(drawn.points, [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  assert.ok(parse({ ...doc, objects: [...doc.objects, drawn] }).doc);
  const translated = m.moveBoardObjects({ ...doc, objects: [...doc.objects, drawn] }, new Set(['drawn']), 10, -5).objects.at(-1);
  assert.equal(translated.x, -10); assert.equal(translated.y, 25);
  assert.deepEqual(translated.points, drawn.points);
}
assert.equal(m.pasteBoardSelection(doc, { ...fragment, version: 2 }, () => `v2-${++nextId}`).doc.version, 2);

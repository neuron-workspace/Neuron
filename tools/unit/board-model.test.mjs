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
assert.ok(parse({ ...doc, version: 5 }).error);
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

const base = { x: 1, y: 2, width: 3, height: 4 };
const file = { ...base, type: 'file', id: 'file', path: 'notes/a.md', title: 'Read me', votes: 999, extra: true };
const video = { ...base, type: 'video', id: 'video', path: 'assets/movie.webm' };
const code = { ...base, type: 'code', id: 'code', language: 'html', code: '<script>alert(1)</script>', votes: 0 };
const v3 = { ...doc, version: 3, objects: [...doc.objects, stroke, file, video, code] };
assert.deepEqual(m.parseBoard(m.serializeBoard(v3)).doc, v3);
assert.equal(m.pasteBoardSelection(doc, m.copyBoardSelection(v3, new Set(['file'])), () => 'pasted').doc.version, 3);
assert.equal(m.pasteBoardSelection(doc, m.copyBoardSelection(v3, new Set(['s'])), () => 'plain').doc.version, 2);
assert.equal(m.pasteBoardSelection(v3, fragment, () => 'paste-' + nextId++).doc.version, 3);
const withItem = (item, version = 3) => parse({ ...doc, version, objects: [...doc.objects, item] });
for (const version of [1, 2]) {
  for (const item of [{ ...file, votes: undefined }, video, { ...code, votes: undefined }, { ...doc.objects[1], id: 'v', votes: 1 }]) {
    assert.ok(withItem(item, version).error, item.type);
  }
}
for (const ext of ['md', 'mdx', 'db', 'csv', 'html', 'board', 'canvas']) assert.ok(withItem({ ...file, path: 'd/a.' + ext }).doc);
for (const ext of ['mp4', 'webm', 'ogv', 'mov', 'M4V']) assert.ok(withItem({ ...video, path: 'clip.' + ext }).doc);
for (const item of [file, video]) {
  for (const prefix of ['../', 'a/../', 'c:/', '/', 'a//', 'a/./', 'https://a/', 'file:', 'data:', 'neuron-file:', 'a\\', 'a\0', 'x'.repeat(4096)]) {
    assert.ok(withItem({ ...item, path: prefix + item.path }).error, prefix);
  }
  for (const path of [undefined, null, 42, '', 'a.png', 'a.exe', item === file ? video.path : file.path]) assert.ok(withItem({ ...item, path }).error);
}
for (const votes of [-1, 1000, 1.1, '2', true, null]) assert.ok(withItem({ ...video, votes }).error);
for (const [o, field, limit] of [[file, 'title', 100000], [code, 'code', 100000], [code, 'language', 128]]) {
  assert.ok(withItem({ ...o, [field]: 'x'.repeat(limit) }).doc);
  for (const value of [null, undefined, [], 0, 'x'.repeat(limit + 1)]) assert.ok(withItem({ ...o, [field]: value }).error);
}
assert.ok(withItem({ ...code, type: 'unknown' }).error);
for (const extra of [{ routing: 'spline' }, { mindMap: 1 }, { dashed: 'yes' }]) {
  assert.ok(parse({ ...v3, connectors: [{ ...doc.connectors[0], ...extra }] }).error);
}
const layer = { id: 'work', name: 'Work', visible: false, locked: true, extra: 1 };
const layered = { ...doc.objects[1], id: 'layered', layerId: layer.id };
const step = { x: -1_000_000, y: 1_000_000, zoom: 0.05, note: '', extra: true };
const tour = { id: 'walk', name: 'Walkthrough', steps: [step, { ...step, zoom: 4, note: 'End' }] };
const chart = { ...base, id: 'chart', type: 'chart', path: 'data/sales.db', chart: 'bar', xColumn: 'day', yColumn: 'total', table: 'sales' };
const card = { ...base, id: 'card', type: 'card', path: 'data/people.csv', rowKey: '42', fields: ['name', 'email'] };
const shapes = ['terminator', 'parallelogram', 'triangle', 'cylinder'].map(shape =>
  ({ ...base, type: 'shape', shape, id: shape, text: '', fill: '#ffffff', stroke: '#000000' }));
const edge = { ...doc.connectors[0], dashed: true };
const v4 = { ...v3, version: 4, layers: [layer], tours: [tour], objects: [...v3.objects, layered, chart, card, ...shapes],
  connectors: [{ ...edge, width: 1.5, dash: 'dotted' }] };
for (const board of [v3, v4, { ...doc, version: 4 }]) {
  const text = JSON.stringify(board, null, 2) + '\n';
  const parsed = m.parseBoard(text);
  assert.deepEqual(parsed.doc, board);
  assert.equal(m.serializeBoard(parsed.doc), text);
}
assert.equal(m.needsBoardV4(v3), false);
assert.equal(m.needsBoardV4({ ...doc, connectors: [edge] }), false);
assert.equal(m.needsBoardV4(file), false);
for (const item of [layered, chart, card, ...shapes]) assert.equal(m.needsBoardV4(item), true);
for (const [ids, version] of [[['s'], 2], [['file'], 3], [['chart'], 4], [['s', 't'], 4]]) {
  const selection = m.copyBoardSelection(v4, new Set(ids));
  const result = m.pasteBoardSelection(doc, selection, () => 'copy-' + nextId++).doc;
  assert.equal(result.version, version);
  assert.deepEqual(parse(result).doc, result);
}

// Each feature independently requires v4, even an empty document-level list.
for (const change of [
  { layers: [] }, { tours: [] }, { layers: [layer], objects: [...doc.objects, layered] },
  ...[chart, card, ...shapes].map(item => ({ objects: [...doc.objects, item] })),
  ...[{ width: 1 }, { width: 12 }, { dash: 'solid' }, { dash: 'dashed' }, { dash: 'dotted' }]
    .map(style => ({ connectors: [{ ...edge, ...style }] })),
]) {
  const older = { ...doc, version: 3, ...change };
  for (const version of [1, 2, 3]) assert.ok(parse({ ...older, version }).error);
  assert.equal(m.needsBoardV4(older), true);
  assert.equal(m.boardVersion(older), 4);
  assert.deepEqual(m.parseBoard(m.serializeBoard(older)).doc, { ...older, version: 4 });
}
assert.ok(withItem(layered, 4).error);
for (const layerId of ['missing', '', null, 1]) assert.ok(parse({ ...v4, objects: [...v3.objects, { ...layered, layerId }] }).error);
const layers = Array.from({ length: 50 }, (_, i) => ({ ...layer, id: String(i), name: 'x'.repeat(200) }));
assert.ok(parse({ ...doc, version: 4, layers }).doc);
for (const invalid of [null, [layer, layer], [...layers, layer], ...[{ id: '' }, { name: '' }, { name: 'x'.repeat(201) },
  { visible: 'yes' }, { locked: undefined }].map(patch => [{ ...layer, ...patch }])]) {
  assert.ok(parse({ ...doc, version: 4, layers: invalid }).error);
}
for (const style of [{ width: 0 }, { width: 13 }, { width: '1' }, { width: null }, { dash: 'dots' }, { dash: ['solid'] }, { dash: null }]) {
  assert.ok(parse({ ...v4, connectors: [{ ...edge, ...style }] }).error);
}
for (const shape of ['star', ['triangle'], null]) assert.ok(withItem({ ...shapes[0], shape }, 4).error);

for (const item of [chart, card]) {
  for (const path of ['data/a.CSV', 'data/a.DB']) assert.ok(withItem({ ...item, path }, 4).doc);
  for (const path of ['../a.csv', 'data/../a.db', '/a.csv', 'C:/a.db', 'a.md', 'https://host/a.csv', 'data\\a.db', null]) {
    assert.ok(withItem({ ...item, path }, 4).error);
  }
}
for (const kind of ['bar', 'line', 'pie']) assert.ok(withItem({ ...chart, chart: kind, table: undefined }, 4).doc);
for (const kind of ['scatter', undefined, ['bar']]) assert.ok(withItem({ ...chart, chart: kind }, 4).error);
for (const [item, key] of [[chart, 'xColumn'], [chart, 'yColumn'], [chart, 'table'], [card, 'rowKey']]) {
  assert.ok(withItem({ ...item, [key]: 'x'.repeat(256) }, 4).doc);
  for (const value of ['', null, 1, 'x'.repeat(257)]) assert.ok(withItem({ ...item, [key]: value }, 4).error);
  if (key !== 'table') assert.ok(withItem({ ...item, [key]: undefined }, 4).error);
}
for (const fields of [undefined, [], Array(20).fill('x'.repeat(256))]) assert.ok(withItem({ ...card, fields }, 4).doc);
for (const fields of [null, 'name', [''], [1], ['x'.repeat(257)], Array(21).fill('x')]) assert.ok(withItem({ ...card, fields }, 4).error);

const tours = Array.from({ length: 50 }, (_, i) => ({ ...tour, id: String(i), steps: [] }));
assert.ok(parse({ ...v4, tours }).doc);
assert.ok(parse({ ...v4, tours: [{ ...tour, name: 'x'.repeat(200), steps: Array(200).fill({ ...step, note: 'x'.repeat(2000) }) }] }).doc);
for (const invalid of [null, [...tours, tour], ...[{ id: '' }, { name: '' }, { name: 'x'.repeat(201) }, { steps: null },
  { steps: Array(201).fill(step) }].map(patch => [{ ...tour, ...patch }])]) {
  assert.ok(parse({ ...v4, tours: invalid }).error);
}
for (const patch of [{ x: -1_000_001 }, { y: '2' }, { zoom: 0.049 }, { zoom: 5 }, { zoom: '1' }, { note: undefined }, { note: 'x'.repeat(2001) }]) {
  assert.ok(parse({ ...v4, tours: [{ ...tour, steps: [{ ...step, ...patch }] }] }).error);
}
{ // Pasting from another board drops unknown layers and does not bump a v1 board.
  const sticky = { id: 'p', type: 'sticky', x: 0, y: 0, width: 10, height: 10, text: '', fill: '#fff0a6' };
  const from = { ...m.emptyBoard(), version: 4, layers: [{ id: 'L', name: 'L', visible: true, locked: false }], objects: [{ ...sticky, layerId: 'L' }] };
  const target = { ...m.emptyBoard(), version: 1 };
  let n = 0; const pasted = m.pasteBoardSelection(target, m.copyBoardSelection(from, new Set(['p'])), () => 'n' + n++).doc;
  assert.equal(pasted.objects[0].layerId, undefined);
  assert.ok(m.parseBoard(m.serializeBoard(pasted)).doc);
  const plain = m.pasteBoardSelection(target, { ...target, objects: [sticky] }, () => 'q' + n++).doc;
  assert.equal(plain.version, 1);
  const same = m.pasteBoardSelection(from, m.copyBoardSelection(from, new Set(['p'])), () => 'r' + n++).doc;
  assert.equal(same.objects[1].layerId, 'L');
}
console.log('board model tests passed');

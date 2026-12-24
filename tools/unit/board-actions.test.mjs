import { build } from 'esbuild';
import assert from 'node:assert/strict';

const { outputFiles } = await build({
  stdin: { contents: "export * from './actions'; export * from './transfer';", resolveDir: 'src/renderer/features/board' },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { layoutSelection, inspectObject, stickiesFromText, vote, clearVotes, explorerDrop,
  protectedObjects, visibleBoard, keepPositions, assignLayer, resizeGeometry } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const origin = { x: 3, y: 7 };
let n = 0;
const id = () => String(++n);
const notes = stickiesFromText(' first \r\n\n \t \nsecond\rthird \n', origin, id);
const positions = objects => objects.map(o => [o.x, o.y]);
assert.deepEqual(notes.map(o => o.text), ['first', 'second', 'third']);
assert.deepEqual(positions(notes), [[3, 7], [199, 7], [3, 143]]);
assert.deepEqual(stickiesFromText(' \n ', origin, id), []);
const doc = { version: 2, objects: [
  { ...notes[0], x: 24, y: 26, width: 30, height: 20 },
  { ...notes[1], x: 21, y: 24, width: 10, height: 14 },
  { ...notes[2], x: 27, y: 30, width: 22, height: 17 },
  { ...notes[0], id: 'other' },
] };
const selection = new Set(['1', '2', '3']);
for (const [name, expected] of [
  ['Grid', [[21, 24], [67, 24], [21, 60]]],
  ['Stack vertical', [[21, 24], [21, 60], [21, 90]]],
  ['Stack horizontal', [[21, 24], [67, 24], [93, 24]]],
  ['Tidy', [[32, 32], [16, 32], [32, 64]]],
]) {
  const result = layoutSelection(doc, selection, name);
  assert.equal(result.version, 2);
  assert.deepEqual(positions(result.objects.slice(0, 3)), expected, name);
  assert.equal(result.objects[3], doc.objects[3]);
  assert.deepEqual(layoutSelection(result, selection, name), result);
}
const frame = { type: 'frame', id: 'f', childIds: ['1'], x: 10, y: 10, width: 100, height: 100 };
const framed = { ...doc, objects: [...doc.objects, frame] };
for (const ids of [['2', 'f'], ['2', 'f', '1']]) {
  const moved = layoutSelection(framed, new Set(ids), 'Grid');
  assert.deepEqual(positions(moved.objects), [[140, 26], [10, 10], [27, 30], [3, 7], [126, 10]]);
}
const resized = inspectObject(framed, frame, { x: 0, y: -20, width: 1, height: 2 });
assert.deepEqual(positions(resized.objects)[0], [14, -4]);
assert.deepEqual(resized.objects.at(-1), { ...frame, x: 0, y: -20, width: 1, height: 2 });
assert.equal(inspectObject(framed, frame, { ...frame, width: 0 }), framed);
assert.equal(vote(doc, '1', true), doc);
const voted = vote(vote(doc, '1', false), '3', false);
assert.equal(voted.version, 3);
assert.deepEqual(voted.objects.map(o => o.votes), [1, undefined, 1, undefined]);
assert.equal(vote(voted, '1', true).objects[0].votes, 0);
const full = { ...voted, objects: [{ ...notes[0], votes: 999 }] };
assert.equal(vote(full, '1', false), full);
assert.deepEqual(clearVotes(voted).objects.map(o => o.votes), [0, undefined, 0, undefined]);
assert.equal(voted.objects[0].votes, 1);
const paths = new Set(['note.md', 'art/a.png', 'clip.mov', 'bad.js']);
const drop = (path, folder = false) => explorerDrop(JSON.stringify({ path, folder }), paths, origin);
assert.equal(drop('note.md').type, 'file');
assert.equal(drop('art/a.png').alt, 'a.png');
assert.equal(drop('clip.mov').type, 'video');
assert.equal(drop('note.md', true), null);
assert.equal(drop('missing.md'), null);
assert.equal(drop('bad.js'), null);
assert.equal(explorerDrop('{', paths, origin), null);
const layered = {
  ...framed, version: 4, frameOrder: ['f'],
  layers: [
    { id: 'front', visible: true, locked: true },
    { id: 'back', visible: true, locked: false },
    { id: 'off', visible: false, locked: false },
  ],
  objects: framed.objects.map((o, i) => ({ ...o, layerId: ['front', 'back', 'off', undefined, 'off'][i] })),
  connectors: ['2', '3'].map(id => ({ id: 'e' + id, from: { objectId: '1' }, to: { objectId: id } })),
};
const visible = visibleBoard(layered);
assert.deepEqual(visible.objects.map(o => o.id), ['2', '1', 'other']);
assert.deepEqual(visible.frameOrder, []);
assert.deepEqual(visible.connectors.map(c => c.id), ['e2']);
const fixed = protectedObjects(layered);
assert.deepEqual([...fixed.keys()], ['1', '3', 'f']);
const shifted = { ...layered, objects: layered.objects.map(o => ({ ...o, x: o.x + 20 })) };
assert.deepEqual(positions(keepPositions(shifted, fixed).objects), [[24, 26], [41, 24], [27, 30], [23, 7], [10, 10]]);
assert.ok(!('layerId' in assignLayer(layered, selection).objects[0]));
assert.equal(layered.objects[0].layerId, 'front');
assert.equal(vote(layered, '2', false).version, 4);

const box = { x: 100, y: 100, width: 100, height: 50 };
for (const [handle, dx, dy, normal, proportional] of [
  ['left', -20, 8, [80, 100, 120, 50], [80, 95, 120, 60]],
  ['right', 20, 8, [100, 100, 120, 50], [100, 95, 120, 60]],
  ['top', 8, -10, [100, 90, 100, 60], [90, 90, 120, 60]],
  ['bottom', 8, 10, [100, 100, 100, 60], [90, 100, 120, 60]],
  ['top-left', -20, -5, [80, 95, 120, 55], [80, 90, 120, 60]],
  ['top-right', 20, -5, [100, 95, 120, 55], [100, 90, 120, 60]],
  ['bottom-left', -10, 10, [90, 100, 110, 60], [80, 100, 120, 60]],
  ['bottom-right', 10, 10, [100, 100, 110, 60], [100, 100, 120, 60]],
]) {
  for (const aspect of [false, true]) {
    const [x, y, width, height] = aspect ? proportional : normal;
    assert.deepEqual(resizeGeometry(box, handle, dx, dy, aspect), { x, y, width, height }, handle);
  }
}
assert.deepEqual(resizeGeometry(box, 'top-left', 200, 200, false), { x: 180, y: 130, width: 20, height: 20 });
assert.deepEqual(resizeGeometry(box, 'left', 200, 0, true), { x: 160, y: 115, width: 40, height: 20 });
console.log('board actions tests passed');

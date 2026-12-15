import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const outfile = resolve('tools/.board-structured.tmp.mjs');
await build({ entryPoints: ['src/renderer/features/board/structured.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
const m = await import(pathToFileURL(outfile)); rmSync(outfile);
const empty = { format: 'neuron-board', version: 1, objects: [], connectors: [], frameOrder: [] };
let n = 0; const id = () => `id${++n}`;
const first = m.instantiateTemplate(empty, 'mind-map', id, 0, 0);
const second = m.instantiateTemplate(first.doc, 'mind-map', id, 500, 0);
assert.equal(new Set([...second.doc.objects, ...second.doc.connectors].map(o => o.id)).size, 10);
assert.equal(second.doc.version, 2);
const root = first.doc.objects[0].id;
const added = m.addMindMapChild(first.doc, root, id);
assert.equal(added.doc.connectors.at(-1).to.objectId, added.id);
assert.equal(new Set(added.doc.objects.slice(1).map(o => o.y)).size, 3);
assert.equal(m.addMindMapChild(empty, 'missing', id), null);
const branch = m.addMindMapChild(added.doc, added.doc.objects[1].id, id);
assert.equal(new Set(branch.doc.objects.slice(2).map(o => o.y)).size, 3);
const elbow = m.connectorGeometry([0, 0], [100, 100], 'right', 'top', 'elbow');
assert.ok(elbow.path.includes('L 100,60 L 100,100'));
assert.deepEqual(elbow.end, [0, -1]);
for (const routing of ['straight', 'elbow', 'curved']) {
  const g = m.connectorGeometry([0, 0], [100, 100], 'right', 'left', routing);
  assert.ok(g.path.startsWith('M 0,0'));
  assert.ok(g.path.endsWith('100,100'));
  assert.ok(g.label.every(Number.isFinite));
}
const upgraded = { ...first.doc, version: 3 };
assert.equal(m.addMindMapChild(upgraded, root, id).doc.version, 3);
assert.equal(m.instantiateTemplate(upgraded, 'retrospective', id, 0, 0).doc.version, 3);

// Timeline template: horizontal axis + 6 dated milestones
const tl = m.instantiateTemplate(empty, 'timeline', id, 100, 200);
assert.equal(tl.doc.objects.filter(o => o.type === 'shape').length, 6);
assert.equal(tl.doc.objects.filter(o => o.type === 'stroke').length, 1);
assert.equal(tl.doc.connectors.length, 5);
assert.equal(tl.doc.version, 2);

// Story map template: 4 backbone activities, 3 release rows of stickies, 3 frames per release
const sm = m.instantiateTemplate(empty, 'story-map', id, 0, 0);
assert.equal(sm.doc.objects.filter(o => o.type === 'shape').length, 4);
assert.equal(sm.doc.objects.filter(o => o.type === 'sticky').length, 12);
const smFrames = sm.doc.objects.filter(o => o.type === 'frame');
assert.equal(smFrames.length, 3);
assert.equal(sm.doc.frameOrder.length, 3);
for (const f of smFrames) assert.equal(f.childIds.length, 4);

// Org chart layout: top-down tree, siblings centered under parent, no overlaps, handles cycles
const box = (oid, x = 0, y = 0, w = 100, h = 60) => ({
  id: oid, type: 'shape', shape: 'rectangle', text: oid, x, y, width: w, height: h, fill: '#ffffff', stroke: '#333333',
});
const link = (eid, from, to) => ({
  id: eid, from: { objectId: from, side: 'right' }, to: { objectId: to, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333',
});
const orgDoc = {
  format: 'neuron-board',
  version: 2,
  frameOrder: [],
  objects: [box('ceo', 200, 50), box('vp1', 0, 0, 120, 60), box('vp2', 0, 0, 120, 60), box('ic1'), box('ic2'), box('other', 900, 900)],
  connectors: [link('e1', 'ceo', 'vp1'), link('e2', 'ceo', 'vp2'), link('e3', 'vp1', 'ic1'), link('e4', 'vp1', 'ic2'), link('e5', 'ic1', 'ceo')],
};
const laid = m.layoutOrgChart(orgDoc, 'ceo');
const byId = new Map(laid.objects.map(o => [o.id, o]));
assert.deepEqual([byId.get('ceo').x, byId.get('ceo').y], [200, 50], 'root stays anchored');
assert.deepEqual([byId.get('other').x, byId.get('other').y], [900, 900], 'unreachable object stays put');
assert.ok(byId.get('vp1').y > byId.get('ceo').y && byId.get('vp1').y === byId.get('vp2').y);
assert.ok(byId.get('ic1').y > byId.get('vp1').y && byId.get('ic1').y === byId.get('ic2').y);
// Siblings centered under parent
const ceoCenter = byId.get('ceo').x + byId.get('ceo').width / 2;
const kidsLeft = byId.get('vp1').x;
const kidsRight = byId.get('vp2').x + byId.get('vp2').width;
assert.ok(Math.abs((kidsLeft + kidsRight) / 2 - ceoCenter) <= 20);
// No horizontal overlaps at any level
assert.ok(byId.get('vp1').x + byId.get('vp1').width < byId.get('vp2').x);
assert.ok(byId.get('ic1').x + byId.get('ic1').width < byId.get('ic2').x);
assert.equal(m.layoutOrgChart(orgDoc, 'missing'), orgDoc);

console.log('board structured tests passed');

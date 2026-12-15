import { build } from 'esbuild';
import assert from 'node:assert/strict';

const { outputFiles } = await build({
  entryPoints: ['src/renderer/features/board/shape-recognize.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { recognizeShape, recognizedShapeObject } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

function subdivide(verts, steps = 16, jitter = 0) {
  const out = [];
  for (let i = 0; i < verts.length - 1; i++) {
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const dx = jitter ? Math.sin(i * 17 + s * 31) * jitter : 0;
      const dy = jitter ? Math.cos(i * 23 + s * 19) * jitter : 0;
      out.push({
        x: verts[i].x + (verts[i + 1].x - verts[i].x) * t + dx,
        y: verts[i].y + (verts[i + 1].y - verts[i].y) * t + dy,
      });
    }
  }
  out.push({ ...verts[verts.length - 1] });
  return out;
}

const rect = [{ x: 10, y: 20 }, { x: 210, y: 20 }, { x: 210, y: 140 }, { x: 10, y: 140 }, { x: 10, y: 20 }];
const diamond = [{ x: 100, y: 0 }, { x: 200, y: 80 }, { x: 100, y: 160 }, { x: 0, y: 80 }, { x: 100, y: 0 }];
const triangle = [{ x: 100, y: 0 }, { x: 200, y: 150 }, { x: 0, y: 150 }, { x: 100, y: 0 }];
const ellipse = Array.from({ length: 48 }, (_, i) => {
  const a = (i / 47) * Math.PI * 2;
  return { x: 100 + 80 * Math.cos(a), y: 100 + 50 * Math.sin(a) };
});

assert.equal(recognizeShape(rect), 'rectangle');
assert.equal(recognizeShape(subdivide(rect, 16, 6)), 'rectangle');

assert.equal(recognizeShape(diamond), 'diamond');
assert.equal(recognizeShape(subdivide(diamond, 16, 6)), 'diamond');

assert.equal(recognizeShape(triangle), 'triangle');
assert.equal(recognizeShape(subdivide(triangle, 16, 6)), 'triangle');

assert.equal(recognizeShape(ellipse), 'ellipse');
assert.equal(recognizeShape(ellipse.map((p, i) => ({ x: p.x + Math.sin(i * 7) * 4, y: p.y + Math.cos(i * 11) * 4 }))), 'ellipse');

const squiggle = Array.from({ length: 40 }, (_, i) => ({ x: i * 10, y: 80 + Math.sin(i * 0.9) * 50 }));
assert.equal(recognizeShape(squiggle), null);

const closedSquiggle = Array.from({ length: 60 }, (_, i) => {
  const t = (i / 59) * Math.PI * 2;
  const r = 60 + 35 * Math.sin(7 * t);
  return { x: 100 + r * Math.cos(t), y: 100 + r * Math.sin(t) };
});
assert.equal(recognizeShape(closedSquiggle), null);

const line = [{ x: 0, y: 0 }, { x: 50, y: 20 }, { x: 100, y: 40 }, { x: 150, y: 60 }];
assert.equal(recognizeShape(line), null);
assert.equal(recognizeShape([{ x: 0, y: 0 }, { x: 10, y: 10 }]), null);

const obj = recognizedShapeObject('s1', rect);
assert.deepEqual(obj, {
  id: 's1', type: 'shape', shape: 'rectangle', x: 10, y: 20, width: 200, height: 120,
  text: '', fill: '#ffffff', stroke: '#333333',
});
assert.equal(recognizedShapeObject('s2', squiggle), null);

console.log('board shape recognize tests passed');

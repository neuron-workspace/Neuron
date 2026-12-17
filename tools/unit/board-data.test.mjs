import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const outfile = resolve('tools/.board-data.tmp.mjs');
await build({
  entryPoints: ['src/renderer/features/board/board-data.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
});
const m = await import(pathToFileURL(outfile));
rmSync(outfile);

const csv = 'name,score,note\nAlpha,10,ok\nBeta,x,skip\nGamma,20,ok\nDelta,30,ok\n';
assert.equal(m.parseNumericCell('10'), 10);
assert.equal(m.parseNumericCell(' 2.5 '), 2.5);
assert.equal(m.parseNumericCell('x'), null);
assert.equal(m.parseNumericCell(''), null);

const chart = m.chartFromCsv(csv, 'name', 'score');
assert.equal(chart.ok, true);
assert.deepEqual(chart.points.map((p) => [p.label, p.value]), [['Alpha', 10], ['Gamma', 20], ['Delta', 30]]);
assert.equal(chart.truncated, false);

const missing = m.chartFromCsv(csv, 'name', 'missing');
assert.equal(missing.ok, false);
assert.match(missing.error, /Missing column "missing"/);

const many = ['x,y', ...Array.from({ length: 600 }, (_, i) => `${i},${i}`)].join('\n');
const capped = m.chartFromCsv(many, 'x', 'y');
assert.equal(capped.ok, true);
assert.equal(capped.points.length, 500);
assert.equal(capped.truncated, true);

const card = m.cardFromCsv(csv, 'Gamma', ['name', 'score', 'note']);
assert.equal(card.ok, true);
assert.deepEqual(card.fields, [
  { label: 'name', value: 'Gamma' },
  { label: 'score', value: '20' },
  { label: 'note', value: 'ok' },
]);

const gone = m.cardFromCsv(csv, 'Nope');
assert.equal(gone.ok, false);
assert.equal(gone.error, 'Row not found');
assert.equal(gone.missing, true);

const db = JSON.stringify({
  schema: {
    order: ['title', 'count'],
    properties: {
      title: { name: 'Title', type: 'text' },
      count: { name: 'Count', type: 'number' },
    },
  },
  rows: [
    { id: 'r1', values: { title: 'One', count: 4 } },
    { id: 'r2', values: { title: 'Two', count: 7 } },
  ],
});
const dbChart = m.chartFromDb(db, 'Items.db', 'Title', 'Count');
assert.equal(dbChart.ok, true);
assert.deepEqual(dbChart.points.map((p) => [p.label, p.value]), [['One', 4], ['Two', 7]]);

const dbCard = m.cardFromDb(db, 'Items.db', 'r2', ['Title', 'Count']);
assert.equal(dbCard.ok, true);
assert.deepEqual(dbCard.fields, [
  { label: 'Title', value: 'Two' },
  { label: 'Count', value: '7' },
]);

const preview = m.filePreviewFrom('Brief.md', '# Title\nline2\nline3\nline4\nline5\nline6\nline7\n', 'Brief.md');
assert.equal(preview.kind, 'markdown');
assert.deepEqual(preview.lines, ['# Title', 'line2', 'line3', 'line4', 'line5', 'line6']);

const table = m.filePreviewFrom('sales.csv', csv, 'sales.csv');
assert.equal(table.kind, 'table');
assert.equal(table.rows, 4);
assert.equal(table.columns, 3);

assert.equal(m.boardDataTextError('Error: missing'), 'File not found or unreadable.');
assert.ok(m.newBoardDataObject('chart', 'c1', { x: 1, y: 2 }).chart === 'bar');
assert.ok(m.newBoardDataObject('card', 'c2', { x: 1, y: 2 }).rowKey === '1');

console.log('board-data tests passed');

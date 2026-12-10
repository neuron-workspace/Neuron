import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const outfile = resolve('tools/.board-export.tmp.mjs');
await build({ entryPoints: ['src/renderer/features/board/export.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
const { boardTextCsv, orderedFrames } = await import(pathToFileURL(outfile));
rmSync(outfile);
const doc = { frameOrder: ['b', 'a'], objects: [
  { id: 'a', type: 'frame', title: 'A' }, { id: 'b', type: 'frame', title: 'B' },
  { id: 's', type: 'sticky', text: ' =SUM(1,2)\n"x"' },
  { id: 't', type: 'text', text: '@cmd' }, { id: 'i', type: 'image', alt: '\tvalue' },
  { id: 'pen', type: 'stroke' },
], connectors: [{ label: '-2' }], commentThreads: [{ comments: [{ text: 'Do not export this comment' }] }] };
assert.deepEqual(orderedFrames(doc).map(o => o.id), ['b', 'a']);
assert.equal(boardTextCsv(doc), 'type,text\nframe,A\nframe,B\nsticky,"\' =SUM(1,2)\n""x"""\ntext,\'@cmd\nimage,\'\tvalue\nconnector,\'-2\n');

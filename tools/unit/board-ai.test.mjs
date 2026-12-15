import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents: `export * from './board-ai'; export * from './tour-view';
      export { visibleBoard } from './actions'; export { emptyBoard, parseBoard, serializeBoard } from './model';`,
    resolveDir: 'src/renderer/features/board',
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const {
  boardProviders, providerLabel, setupHint, summaryPrompt, diagramPrompt, importDiagramReply, sendBoardPrompt,
  visibleBoard, emptyBoard, parseBoard, serializeBoard, recordStep, stepView,
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const local = { id: 'local', name: 'Local model' };
const cloud = { id: 'openai', name: 'OpenAI' };
const connectors = [cloud, local, { id: 'other' }];
assert.deepEqual(boardProviders(connectors, () => 'not-set-up'), []);
assert.match(setupHint, /Settings › Connectors/);
assert.deepEqual(boardProviders(connectors, id => id === 'local' ? 'configured' : 'not-set-up'), [local]);
assert.deepEqual(boardProviders(connectors, () => 'connected'), [cloud, local]);
assert.match(providerLabel(cloud), /OpenAI \(cloud\)/);
assert.match(providerLabel(local, 'http://127.0.0.1:4455/v1'), /\(local\).*127.0.0.1:4455/);
const remote = providerLabel(local, 'https://example.org/v1');
assert.ok(remote.includes('remote') && remote.includes('example.org'), remote);

const prompt = summaryPrompt({
  objects: [{ type: 'frame', title: 'Launch' }, { type: 'sticky', text: 'Ship Friday' },
    { type: 'video', path: 'private.mp4' }, { type: 'file', title: 'Notes', path: 'private.md' }],
  connectors: [{ label: 'review' }], tours: [{ name: 'private' }],
});
assert.match(prompt.text, /Markdown.*\n\nframe: Launch\nsticky: Ship Friday\nfile: Notes\nconnector: review$/);
assert.doesNotMatch(prompt.text, /private/);
assert.equal(prompt.truncated, false);
const sticky = text => summaryPrompt({ objects: [{ type: 'sticky', text }], connectors: [] });
assert.equal(sticky('   '), null);
const budget = 20_000 - sticky('a').text.length + 1;
assert.equal(sticky('x'.repeat(budget)).truncated, false);
assert.equal(sticky('x'.repeat(budget + 1)).text.length, 20_000);
assert.equal(sticky('x'.repeat(budget + 1)).truncated, true);
assert.equal(sticky('x'.repeat(budget - 1) + '🙂').text.length, 19_999);

const selection = [
  { id: 'a', type: 'sticky', text: ' Draft ', x: 10, y: 45, width: 80, height: 60, fill: '#ffffff' },
  { id: 'b', type: 'shape', shape: 'rectangle', text: 'Publish', x: 150, y: 20, width: 120, height: 80, fill: '#ffffff', stroke: '#333333' },
];
const board = {
  ...emptyBoard(), version: 4, layers: [{ id: 'off', name: 'Hidden', visible: false, locked: false }],
  objects: [...selection, { ...selection[0], id: 'c', type: 'text', text: 'Other text', fontSize: 20, color: '#333333' },
    { ...selection[0], id: 'd', layerId: 'off', text: 'Hidden layer' },
    { ...selection[1], id: 'e', text: 'Unselected' }],
  connectors: [{ id: 'edge', from: { objectId: 'a', side: 'right' }, to: { objectId: 'b', side: 'left' },
    start: 'none', end: 'arrow', color: '#333333', label: 'Private label' }],
};
const selected = new Set(['a', 'b', 'c', 'd']);
const visible = visibleBoard(board);
assert.match(diagramPrompt(visible, selected, false).text, /Mermaid flowchart.*\n\nDraft\nPublish$/);
assert.match(diagramPrompt(visible, selected, true).text, /^.*\n\nPublish$/);
assert.equal(diagramPrompt(visible, new Set(['a']), true), null);
assert.equal(diagramPrompt(visible, new Set(['c', 'd']), false), null);
const large = diagramPrompt({ objects: [{ ...selection[0], text: 'x'.repeat(25_000) }] }, selected, false);
assert.equal(large.text.length, 20_000);
assert.equal(large.truncated, true);

let id = 0;
const diagram = reply => importDiagramReply(board, selection, reply, () => 'node' + id++);
const before = serializeBoard(board);
const imported = diagram(['Intro', '```mermaid', '%% Steps', 'flowchart TD', 'A[Draft] --> B[Publish]', 'style A fill:red',
  '```', '```mermaid', 'graph TD', 'C', '```'].join('\r\n'));
assert.deepEqual(parseBoard(serializeBoard(imported.doc)).doc, imported.doc);
const added = imported.doc.objects.filter(o => imported.ids.has(o.id));
assert.deepEqual(added.map(o => o.text), ['Draft', 'Publish']);
assert.ok(added.every(o => o.type === 'shape' && o.x > 270));
assert.equal(added[0].y, 20);
assert.equal(imported.doc.connectors.length, 2);
assert.match(imported.message, /skipped.*style/);
assert.equal(diagram('  graph TD; A --> B').ids.size, 2);
assert.equal(diagram('flowchart LR\nA').ids.size, 1);
for (const bad of ['Intro\nflowchart TD\nA', '```js\ngraph TD\nA\n```', '```mermaid\ngraph TD\nA', 'graphical']) {
  assert.throws(() => diagram(bad), /Mermaid flowchart/);
}
assert.throws(() => diagram('```mermaid\nsequenceDiagram\nA\n```'), /unsupported diagram type/);
assert.throws(() => diagram('flowchart TD'), /No nodes/);
assert.equal(serializeBoard(board), before);

globalThis.window = { electronAPI: { ai: { complete: async request => {
  assert.deepEqual(request, { provider: 'local', messages: [{ role: 'user', content: prompt.text }] });
  return { success: true, text: 'Summary' };
} } } };
assert.equal(await sendBoardPrompt('local', prompt), 'Summary');
window.electronAPI.ai.complete = async () => ({ success: false, error: 'Offline', text: 'Partial' });
await assert.rejects(sendBoardPrompt('local', prompt), /Offline/);
window.electronAPI.ai.complete = async () => ({ success: true, text: ' ' });
await assert.rejects(sendBoardPrompt('local', prompt), /no text/);

const size = { clientWidth: 800, clientHeight: 500 };
const view = { pan: { x: -40, y: 90 }, zoom: 2 };
const step = recordStep(view, size, 'Welcome');
assert.deepEqual(step, { x: 220, y: 80, zoom: 2, note: 'Welcome' });
assert.deepEqual(stepView(step, size), view);
assert.deepEqual(stepView(step, { clientWidth: 1000, clientHeight: 420 }).pan, { x: 60, y: 50 });
assert.deepEqual(recordStep({ pan: { x: 1e6, y: -1e6 }, zoom: .05 }, size, ''),
  { x: -1e6, y: 1e6, zoom: .05, note: '' });
console.log('Board AI prompts, connectors and tour views passed.');

import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: "export * from './board-ai'; export * from './tour-view';", resolveDir: 'src/renderer/features/board' },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { boardProviders, providerLabel, setupHint, summaryPrompt, sendBoardPrompt, recordStep, stepView } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const local = { id: 'local', name: 'Local model' };
const cloud = { id: 'openai', name: 'OpenAI' };
const connectors = [cloud, local, { id: 'other' }];
assert.deepEqual(boardProviders(connectors, () => 'not-set-up'), []);
assert.match(setupHint, /Settings › Connectors/);
assert.deepEqual(boardProviders(connectors, id => id === 'local' ? 'configured' : 'not-set-up'), [local]);
assert.deepEqual(boardProviders(connectors, () => 'connected'), [cloud, local]);
assert.match(providerLabel(cloud), /OpenAI \(cloud\)/);
assert.match(providerLabel(local, 'http://127.0.0.1:4455/v1'), /\(local\).*127.0.0.1:4455/);
assert.match(providerLabel(local, 'https://example.org/v1'), /remote.*example.org/);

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

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
globalThis.window = window; globalThis.document = document; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const calls = [];
window.electronAPI = { publish: {
  targets: async () => ({ success: true, targets: [{ kind: 'netlify', site: 'abc' }] }),
  test: async kind => { calls.push(['test', kind]); return { success: true }; },
  deleteTarget: async kind => { calls.push(['delete', kind]); return { success: true }; },
  clearToken: async kind => { calls.push(['clear', kind]); return { success: true }; },
} };
window.confirm = () => true;
const outfile = path.resolve('tools/.publish-page-test.cjs');
await build({ entryPoints: ['src/renderer/features/settings/PublishPage.tsx'], bundle: true, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', outfile, logLevel: 'silent' });
const require = createRequire(import.meta.url);
let Page;
try { Page = require(outfile).default; } finally { rmSync(outfile, { force: true }); }
const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = React;
const root = createRoot(document.getElementById('root'));
await act(async () => root.render(React.createElement(Page)));
assert.match(document.body.textContent, /Netlify/);
const click = async label => { const button = [...document.querySelectorAll('button')].find(b => b.textContent === label); assert.ok(button, label); await act(async () => button.dispatchEvent(new window.Event('click', { bubbles: true }))); };
await click('Test connection');
assert.deepEqual(calls[0], ['test', 'netlify']);
assert.match(document.body.textContent, /connection succeeded/);
await click('Remove');
assert.deepEqual(calls.slice(1), [['delete', 'netlify'], ['clear', 'netlify']]);
await click('Add target');
assert.ok(document.querySelector('input[type="password"]'));
await act(async () => root.unmount());

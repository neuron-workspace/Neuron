import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
globalThis.window = window; globalThis.document = document; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// The dialog's layers dispatch their own events on the document: they must be the document's kind (as in template-dialog.test.mjs).
for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLSelectElement', 'HTMLAnchorElement', 'SVGElement',
  'Node', 'Element', 'Text', 'DocumentFragment', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'MutationObserver']) {
  if (window[name]) globalThis[name] = window[name];
}
globalThis.NodeFilter ??= window.NodeFilter ?? { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
globalThis.getComputedStyle ??= () => ({ getPropertyValue: () => '' });
window.getComputedStyle ??= globalThis.getComputedStyle;
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
const calls = [];
// Hostile names, as a note or folder could be called: they must show as text, never as markup.
const hostile = '<img src=x onerror=alert(1)>';
const file = (p, size = 120) => ({ path: p, size, sha256: 'a'.repeat(64) });
let previewResult = { hash: 'b'.repeat(64), files: [file('index.html'), file(`${hostile}.html`, 2048)], strippedLinks: ['index.md: secret.md'], blocked: ['.env'], errors: ['index.md: AWS access key detected'], added: ['index.html'], changed: [], removed: ['old.html'] };
let deployments = [{ kind: 'netlify', ref: 'c'.repeat(32), target: { kind: 'netlify', site: 'abc' }, url: 'https://abc.netlify.app/', status: 'complete', publishedAt: 0, fileCount: 3, removable: true }];
let selection = { success: true, workspace: '/ws', paths: ['index.md', `${hostile}.md`] };
const sectionListeners = [];
window.electronAPI = {
  publish: {
    targets: async () => ({ success: true, targets: [{ kind: 'netlify', site: 'abc' }] }),
    test: async kind => { calls.push(['test', kind]); return { success: true }; },
    deleteTarget: async kind => { calls.push(['delete', kind]); return { success: true }; },
    clearToken: async kind => { calls.push(['clear', kind]); return { success: true }; },
    deployments: async dir => { calls.push(['deployments', dir]); return { success: true, deployments, damaged: [] }; },
    takeSelection: async () => { const s = selection; selection = { success: true, workspace: null, paths: [] }; return s; },
    preview: async (...args) => { calls.push(['preview', ...args]); return { success: true, preview: previewResult }; },
    publish: async (...args) => { calls.push(['publish', ...args]); deployments = [...deployments, { ...deployments[0], ref: 'd'.repeat(32), url: 'https://new.netlify.app/' }]; return { success: true, url: 'https://new.netlify.app/', ref: 'd'.repeat(32) }; },
    unpublish: async (...args) => { calls.push(['unpublish', ...args]); deployments = deployments.filter(d => d.ref !== args[2]); return { success: true }; },
  },
  windowControls: { onShowSection: fn => { sectionListeners.push(fn); return () => sectionListeners.splice(sectionListeners.indexOf(fn), 1); } },
};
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
const recents = [{ path: '/other', name: 'Other', cloud: false, missing: false, isOpener: true }, { path: '/ws', name: 'Notes', cloud: false, missing: false, isOpener: false }];
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Page, { recents }))));
await settle();
const text = () => document.body.textContent;
const noMarkup = () => assert.equal(document.querySelector('img'), null, 'a hostile name never becomes an element');
assert.match(text(), /Netlify/);
// The handover from "Publish…" picks its workspace and highlights its notes.
assert.equal(document.querySelectorAll('select')[0].value, '/ws');
assert.match(document.querySelector('[data-publish-selection]').textContent, /index\.md/);
assert.ok(document.querySelector('[data-publish-selection]').textContent.includes(hostile));
noMarkup();
assert.ok(calls.some(c => c[0] === 'deployments' && c[1] === '/ws'));
const deployedUrl = new URL(document.querySelector(`[data-deployment="${'c'.repeat(32)}"] p:nth-of-type(2)`).textContent);
assert.equal(deployedUrl.href, 'https://abc.netlify.app/');
const buttons = label => [...document.querySelectorAll('button')].filter(b => b.textContent === label);
const click = async (label, index = 0) => { const button = buttons(label)[index]; assert.ok(button, label); await act(async () => button.dispatchEvent(new window.Event('click', { bubbles: true }))); await settle(); };
await click('Test connection');
assert.deepEqual(calls.find(c => c[0] === 'test'), ['test', 'netlify']);
assert.match(text(), /connection succeeded/);

// The exact preview: files and sizes, blocked items, secret-scan hits; a hit blocks Publish.
await click('Preview…');
assert.deepEqual(calls.find(c => c[0] === 'preview'), ['preview', '/ws', 'netlify', false]);
const dialog = () => document.querySelector('[data-publish-preview]');
assert.ok(dialog(), 'the preview dialog is open');
assert.match(dialog().textContent, /This will be public\./);
for (const expected of ['index.html (new)', '120 B', '2.0 KB', 'AWS access key detected', '.env', 'old.html', 'index.md: secret.md', hostile]) assert.ok(dialog().textContent.includes(expected), expected);
assert.ok(dialog().querySelector('[data-highlighted]'), 'the selected note is highlighted');
noMarkup();
assert.equal(buttons('Publish')[0].disabled, true, 'secret-scan hits block publishing');
await click('Cancel');
assert.equal(dialog(), null);
assert.ok(!calls.some(c => c[0] === 'publish'));

previewResult = { ...previewResult, errors: [] };
await click('Preview…');
assert.equal(buttons('Publish')[0].disabled, false);
await click('Publish');
assert.deepEqual(calls.find(c => c[0] === 'publish'), ['publish', '/ws', 'netlify', 'b'.repeat(64)]);
assert.equal(dialog(), null);
assert.equal(document.querySelector('[data-published-url]').textContent, 'https://new.netlify.app/');
assert.equal(document.querySelector('a[href]'), null, 'the address is text, not a link');
assert.ok(document.querySelector(`[data-deployment="${'d'.repeat(32)}"]`), 'the new deployment is listed');

// One Unpublish per logged deployment, each naming its own entry.
assert.equal(buttons('Unpublish').length, 2);
await click('Unpublish', 1);
assert.deepEqual(calls.find(c => c[0] === 'unpublish'), ['unpublish', '/ws', 'netlify', 'd'.repeat(32)]);
assert.equal(buttons('Unpublish').length, 1);
assert.equal(document.querySelector('[data-published-url]'), null, 'removing the deployment clears its latest address');

await click('Remove');
assert.deepEqual(calls.filter(c => c[0] === 'delete' || c[0] === 'clear'), [['delete', 'netlify'], ['clear', 'netlify']]);
await click('Add target');
assert.ok(document.querySelector('input[type="password"]'));
await act(async () => root.unmount());
assert.equal(sectionListeners.length, 0, 'the section listener is removed');
console.log('publish-page: preview, publish, unpublish and hostile-name checks passed');

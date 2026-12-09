import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { parseHTML } from 'linkedom';

const { window, document } = parseHTML('<html><body></body></html>');
globalThis.window = window;
globalThis.document = document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let timer;
window.setInterval = (fn) => { timer = fn; return 1; };
window.clearInterval = () => {};
const calls = [];
window.electronAPI = { repository: { writable: (file) => new Promise(resolve => calls.push({ file, resolve })) } };
const outfile = 'tools/.workspace-permission-hook.tmp.cjs';
await build({ stdin: { contents: "export { useWorkspacePermission } from './src/renderer/shell/useWorkspacePermission'; export { useDocuments } from './src/renderer/shell/useDocuments';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, packages: 'external', platform: 'node', format: 'cjs', outfile, logLevel: 'silent' });
const require = createRequire(import.meta.url);
let useWorkspacePermission, useDocuments;
try { ({ useWorkspacePermission, useDocuments } = require('../.workspace-permission-hook.tmp.cjs')); } finally { rmSync(outfile, { force: true }); }
const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = React;
let state;
function Host({ path }) { state = useWorkspacePermission(path); return React.createElement('div', null, String(state.readOnly)); }
const container = document.createElement('div');
document.body.appendChild(container);
const root = createRoot(container);
await act(async () => root.render(React.createElement(Host, { path: 'one' })));
assert.equal(state.readOnly, true, 'opening stays read-only until the probe succeeds');
await act(async () => calls.shift().resolve(false));
assert.equal(state.readOnly, true);
await act(async () => timer());
const stale = calls.shift();
await act(async () => state.denied('nested/note.md'));
assert.equal(state.readOnly, true, 'save permission failure locks the workspace');
await act(async () => stale.resolve(true));
assert.equal(state.readOnly, true, 'a stale probe cannot undo a save failure');
await act(async () => timer());
const retry = calls.shift();
assert.equal(retry.file, 'nested/note.md');
await act(async () => retry.resolve(true));
assert.equal(state.readOnly, false, 'permission recovery unlocks the workspace');
await act(async () => root.render(React.createElement(Host, { path: 'two' })));
assert.equal(state.readOnly, true, 'a different workspace must be checked independently');
await act(async () => root.unmount());
let documents;
let writes = [];
window.electronAPI.readNote = async () => 'on disk';
window.electronAPI.writeNote = async (_path, content) => {
  writes.push(content);
  return writes.length === 1 ? { success: false, permissionDenied: true } : { success: true };
};
function DocumentsHost({ readOnly }) {
  const [editor, setEditor] = React.useState({ groups: [{ selected: 'note.md', tabs: ['note.md'], preview: null }], focused: 0 });
  const [notes, setNotesData] = React.useState([]);
  documents = useDocuments({ editor, selectedNote: 'note.md', setEditor, setNotesData, setNotice: () => {}, offerShellConfig: () => {}, permissionDenied: () => {}, readOnly, workspacePath: 'one' });
  return React.createElement('div', null, notes.length);
}
const docsContainer = document.createElement('div');
document.body.appendChild(docsContainer);
const docsRoot = createRoot(docsContainer);
await act(async () => docsRoot.render(React.createElement(DocumentsHost, { readOnly: false })));
await act(async () => { await documents.writeDoc('note.md', 'unsaved edit'); });
assert.deepEqual(writes, ['unsaved edit']);
assert.equal(documents.docs['note.md'], 'unsaved edit', 'failed saves retain the edit');
await act(async () => docsRoot.render(React.createElement(DocumentsHost, { readOnly: true })));
await act(async () => docsRoot.render(React.createElement(DocumentsHost, { readOnly: false })));
await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
assert.deepEqual(writes, ['unsaved edit', 'unsaved edit'], 'permission recovery retries the retained edit');
await act(async () => docsRoot.unmount());
console.log('Workspace permission transitions and retained edits passed.');


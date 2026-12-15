import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';

const { window, document } = parseHTML('<html><body><div id="settings"></div><div id="workspace"></div></body></html>');
globalThis.window = window;
globalThis.document = document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const records = new Map();
const listeners = new Set();
window.electronAPI = {
  platform: 'linux',
  settings: {
    get: async (key) => records.get(key) ?? null,
    set: async (key, value) => { records.set(key, value); for (const fn of listeners) fn(key); return { success: true }; },
    onChanged: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    hasSecret: async () => false, setSecret: async () => ({ success: true }),
  },
  ai: {}, net: {}, terminal: {},
};
const outfile = path.resolve('tools/.plugin-settings.tmp.cjs');
await build({ stdin: { contents: `export { PluginProvider, WorkspacePluginSettings, usePlugins } from './src/renderer/plugins/host';`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', outfile, logLevel: 'silent' });
const require = createRequire(import.meta.url);
let host;
try { host = require(outfile); } finally { rmSync(outfile, { force: true }); }
const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = React;
const activated = [];
const catalog = [{ manifest: { id: 'example', name: 'Example', description: 'Example', category: 'editor', configSchema: [{ key: 'option', type: 'text' }, { key: 'secret', type: 'password' }] }, activate: () => { activated.push('example'); return () => {}; } }];
const bridge = { activeNote: null, noteContent: '', notes: [], notesData: [], openNote() {}, createNote: async () => true, refreshNotes: async () => {} };
let settings, workspace;
function SettingsProbe() { settings = host.usePlugins(); return null; }
function WorkspaceProbe() { workspace = host.usePlugins(); return null; }
const settingsRoot = createRoot(document.getElementById('settings'));
const workspaceRoot = createRoot(document.getElementById('workspace'));
const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
async function showSettings(dir) {
  await act(async () => { settingsRoot.render(React.createElement(host.PluginProvider, { catalog, bridge, workspace: null }, React.createElement(host.WorkspacePluginSettings, { workspace: dir }, React.createElement(SettingsProbe)))); await flush(); });
}
await act(async () => { workspaceRoot.render(React.createElement(host.PluginProvider, { catalog, bridge, workspace: '/one' }, React.createElement(WorkspaceProbe))); await flush(); });
await showSettings('/one');
assert.deepEqual(settings.plugins.map((p) => p.id), ['example']);
assert.equal(settings.isEnabled('example'), false);
await act(async () => { settings.setEnabled('example', true); settings.setConfig('example', { option: 'value', secret: 'hidden' }); await flush(); });
assert.deepEqual(records.get('plugins:/one').config.example, { option: 'value' });
assert.equal(workspace.isEnabled('example'), true);
assert.deepEqual(workspace.getConfig('example'), { option: 'value' });
assert.deepEqual(activated, ['example'], 'only the workspace provider activates the plugin');
await showSettings('/two');
assert.equal(settings.isEnabled('example'), false);
assert.deepEqual(settings.getConfig('example'), {});
await act(async () => { settings.setEnabled('example', true); await flush(); });
assert.equal(records.get('plugins:/two').enabled.example, true);
assert.deepEqual(activated, ['example'], 'editing a second workspace does not activate plugins in Settings');
await act(async () => { settingsRoot.unmount(); workspaceRoot.unmount(); });
console.log('plugin-settings: workspace settings are editable without plugin activation');

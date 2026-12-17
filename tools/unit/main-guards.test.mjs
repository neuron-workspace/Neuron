// Exercise the actual main-process helpers and IPC handlers without starting Electron.
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';
import { build } from 'esbuild';

const bundle = await build({ stdin: { contents: `
  export * from './src/main/repoPath';
  export * from './src/main/htmx/pathPolicy';
  export { folderKey, withName } from './src/main/recentRepos';
  export { settingsSectionOf } from './src/shared/workspace-windows';
  export { createSaveQueue, saveKey, writeAtomically, isOutsideChange, SAVE_CONFLICT, saveConflict, textHash } from './src/main/save-file';
  export { NOTE_READ_LIMIT, TOO_LARGE_TO_OPEN, TOO_LARGE_TO_SAVE } from './src/shared/file-limits';
  export { decodeSecret, hasStoredSecret, carriesApiKey, rendererSettingsValue } from './src/main/secret-storage';
  export { checkRendererSetting } from './src/main/settings-schema';
  export * from './src/main/workspace-rename';
  export { fileKind } from './src/shared/file-kinds';
  export * from './src/main/safe-fs';
  export { validPdfExport } from './src/main/ipc/board-export-validation';
  export { boardImageData, importBoardImage } from './src/main/ipc/board-image-data';
  export { workspaceWritable, isPermissionError } from './src/main/ipc/workspace-permission';
  export { activityEnabled, setActivityEnabled } from './src/main/ipc/activity';
  export { compareProviderConflict, resolveProviderConflict } from './src/main/sync/provider-conflicts';
  export { listWorkspaceConflicts, compareWorkspaceConflict, keepConflictVersion, keepOriginalVersion } from './src/main/sync/conflicts';
  export { parseWebDavTarget, parseWebDavCredentials } from './src/main/sync/webdav-setup';
  export { notePathsOf } from './src/main/ipc/publish/selection';
  export { parsePlainCloudConfig, parsePlainCloudTarget } from './src/main/sync/plain-cloud-target';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', write: false });
const policy = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

// main.ts and the IPC modules it registers (src/main/ipc/*.ts), read as one.
const ipcDir = new URL('../../src/main/ipc/', import.meta.url);
const mainFiles = [new URL('../../src/main/main.ts', import.meta.url),
  ...(realFs.existsSync(ipcDir) ? realFs.readdirSync(ipcDir).filter((name) => name.endsWith('.ts')).sort().map((name) => new URL(name, ipcDir)) : [])];
const asts = mainFiles.map((file) => ts.createSourceFile(path.basename(file.pathname), readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
// Top-level statements of every file, each with its own source file; `export` is dropped so the text runs as a script.
const topLevel = asts.flatMap((ast) => ast.statements.map((node) => ({ node, ast })));
const statementText = ({ node, ast }) => node.getText(ast).replace(/^export\s+/, '');
const helpers = new Set(['entryOf', 'windowOf', 'repoOf', 'resolveInRepo', 'ownsPty', 'safeSettingsKey', 'isRecord', 'SECRETS_KEY', 'saveQueue', 'ownSaves', 'diskText',
  'failure', 'publishWorkspace', 'publishKind', 'knownWorkspace', 'storedSecret', 'readSecret', 'CONNECTOR_NAMES', 'connectorValues', 'moveEntry', 'syncTarget', 'runningSync', 'syncAction', 'webDavConfigOf', 'syncConfigOf',
  'plainCloudConfigOf', 'mirrorConfigOf', 'mirrorInUse', 'plainCloudConnecting', 'connecting', 'lastSuccess', 'syncScheduleMs', 'conflictCounts', 'diskConflictPaths']);
// Walk every nesting level. A new handler cannot silently fall outside this test.
function registrations(ast) {
  const found = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && ['ipcMain.handle', 'ipcMain.on'].includes(node.expression.getText(ast))) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
}
const selected = topLevel.filter(({ node, ast }) => {
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.some((d) => helpers.has(d.name.getText(ast)));
  if (ts.isFunctionDeclaration(node)) return helpers.has(node.name?.text);
  return false;
}).map(statementText).join('\n');
const nested = [];
for (const ast of asts) {
  const visit = (node) => {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ['listRows', 'providerTarget', 'conflictRepo'].includes(d.name.getText(ast)))) nested.push(node.getText(ast));
    ts.forEachChild(node, visit);
  };
  visit(ast);
}
const htmxSource = readFileSync(new URL('../../src/main/htmx/index.ts', import.meta.url), 'utf8');
const htmxAst = ts.createSourceFile('index.ts', htmxSource, ts.ScriptTarget.Latest, true);
const calls = [...asts.flatMap((ast) => registrations(ast)), ...registrations(htmxAst)];
const handlerSource = calls.map((node) => node.getText() + ';').join('\n');
const { outputText } = ts.transpileModule(selected + '\n' + nested.join('\n') + '\n' + handlerSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
const handlers = new Map();
const mainFrame = {};
const sender = { id: 1, mainFrame, send: () => {} };
let destroyed = false;
const entry = { window: { webContents: sender, isDestroyed: () => destroyed }, repo: '/workspace', kind: 'workspace' };
const appWindows = new Map([[1, entry]]);
const writes = [];
const removed = [];
let renameFailures = 0;
let attempts = 0;
let failWrite = false;
let failFallback = false;
let checkRealPaths = false;
let stat = { size: 1, isFile: () => true, isDirectory: () => false };
let missing = false;
// When set, which paths exist, for the rename checks.
let exists = null;
const renamed = [];
let lstatError = null;
const effects = [];
const effect = (name) => (...args) => { effects.push([name, ...args]); };
let settings = { repositories: { current: '/current', recent: ['/recent'] } };
const revealed = [];
let captures = 0;
// The keychain the handlers see, and the AI provider stubs; swapped by the secret checks below.
const keychain = { codec: { available: true } };
// What the stubbed TLS handshake of webdav:fingerprint reports.
let discovered = { pin: 'P'.repeat(43) + '=', certificatePem: 'test certificate', trusted: false };
const ai = { generateText: effect('generateText') };
const publishHandover = [];
const publishCall = (name, value) => (...args) => { effects.push([name, ...args]); return value; };
const publishService = {
  list: publishCall('publishList', []), save: publishCall('publishSave'), remove: publishCall('publishRemove'),
  saveToken: publishCall('publishSaveToken'), clearToken: publishCall('publishClearToken'), test: publishCall('publishTest', Promise.resolve()),
  preview: publishCall('publishPreview', { hash: 'a'.repeat(64) }), publish: publishCall('publishPublish', Promise.resolve({ url: 'https://site.example/', ref: 'c'.repeat(32) })),
  unpublish: publishCall('publishUnpublish', Promise.resolve()), deployments: publishCall('publishDeployments', { deployments: [], damaged: [] }),
};
const context = vm.createContext({
  parseWebDavTarget: policy.parseWebDavTarget, parseWebDavCredentials: policy.parseWebDavCredentials, storeOf: () => null, pendingSyncSetup: new Map(), pairingHosts: new Map(),
  parsePlainCloudConfig: policy.parsePlainCloudConfig, parsePlainCloudTarget: policy.parsePlainCloudTarget,
  appWindows, ptyOwner: new Map([[7, 1]]), syncHosts: new Map(), mirrorHosts: new Map(), syncEnabled: () => true,
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
  path, process, randomBytes, Object, Date: { now: () => 123 }, URL,
  // The only network step of webdav:fingerprint; denied senders must never reach it.
  discoverSpki: async (url) => { effects.push(['discoverSpki', url.href]); return discovered; },
  Buffer,
  validPdfExport: policy.validPdfExport, boardImageData: policy.boardImageData, importBoardImage: policy.importBoardImage, workspaceWritable: policy.workspaceWritable, isPermissionError: policy.isPermissionError,
  activityEnabled: policy.activityEnabled, setActivityEnabled: policy.setActivityEnabled, recentActivity: (dir) => { effect('activity')(dir); return []; },
  openSettingsOpener: () => '/workspace', isInstallWorkspace: () => false, isFolder: () => true,
  listedWorkspaces: (recent) => recent.map((dir) => ({ dir })), listProviderConflicts: async () => [],
  listWorkspaceConflicts: async () => [], compareWorkspaceConflict: policy.compareWorkspaceConflict, keepConflictVersion: policy.keepConflictVersion, keepOriginalVersion: policy.keepOriginalVersion,
  compareProviderConflict: policy.compareProviderConflict, resolveProviderConflict: policy.resolveProviderConflict, writeJournal: {}, notifySyncChanged: effect('syncChanged'),
  dialog: { showSaveDialog: async () => { effect('saveDialog')(); return { canceled: true }; } },
  createSaveQueue: policy.createSaveQueue, saveKey: policy.saveKey,
  isOutsideChange: policy.isOutsideChange, SAVE_CONFLICT: policy.SAVE_CONFLICT, saveConflict: policy.saveConflict, textHash: policy.textHash,
  NOTE_READ_LIMIT: policy.NOTE_READ_LIMIT, TOO_LARGE_TO_OPEN: policy.TOO_LARGE_TO_OPEN, TOO_LARGE_TO_SAVE: policy.TOO_LARGE_TO_SAVE,
  // The real save helper over this file system, with no waits between renames.
  writeAtomically: (fullPath, content, tmp, options = {}) => policy.writeAtomically(fullPath, content, tmp, { beforeReplace: options.beforeReplace, io: {
    open: async (file) => ({ writeFile: async (text) => {
      writes.push({ file, content: text });
      if (failWrite || (failFallback && !file.endsWith('.tmp'))) throw new Error('write failed');
    }, truncate: async () => {}, sync: async () => {}, close: async () => {} }),
    syncDirectory: async () => {},
    rename: async () => {
      attempts++;
      if (renameFailures-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    unlink: async (file) => { removed.push(file); },
  } }, async () => {}),
  console: { error: () => {} },
  resolveInside: policy.resolveInside,
  realpathInside: (...args) => !checkRealPaths || policy.realpathInside(...args),
  resolveInWorkspace: policy.resolveInWorkspace,
  logSave: () => {}, textGuard: () => 'free', capturePreImage: () => { captures++; },
  settingsSectionOf: policy.settingsSectionOf,
  folderKey: policy.folderKey, withName: policy.withName,
  readSettings: () => settings,
  writeSettings: (...args) => { effect('settings')(...args); return true; },
  secretCodec: () => keychain.codec, encodeSecret: (value) => `encrypted:${value}`,
  decodeSecret: policy.decodeSecret, hasStoredSecret: policy.hasStoredSecret, carriesApiKey: policy.carriesApiKey,
  rendererSettingsValue: policy.rendererSettingsValue, checkRendererSetting: policy.checkRendererSetting,
  VIEW_TRUST_KEY: 'htmxViewApprovals',
  createAnthropic: () => (name) => ({ name }), createOpenAI: () => (name) => ({ name }),
  createGoogleGenerativeAI: () => (name) => ({ name }), createOpenRouter: () => (name) => ({ name }),
  createOpenAICompatible: () => (name) => ({ name }),
  generateText: (...args) => ai.generateText(...args),
  listJournalEntries: effect('journal'), restoreJournalEntry: effect('restore'),
  diagnostics: { write: effect('diagnostics') },
  requestPublic: effect('network'),
  ptys: new Map([[7, { write: effect('ptyWrite'), resize: effect('ptyResize'), kill: effect('ptyKill') }]]),
  ptyHistory: new Map([[7, 'history']]),
  shell: { showItemInFolder: (dir) => revealed.push(dir), trashItem: async (file) => { effects.push(['trash', file]); } },
  repoInfo: (dir) => ({ path: dir }),
  openWorkspace: (dir, from) => { effect('openWorkspace')(dir, from); return true; },
  // Publish: the service and the selection hand-over record every call that reaches them.
  usableRepo: (dir) => dir, notePathsOf: policy.notePathsOf,
  publishSelection: { set: (workspace, paths) => { effects.push(['publishSelect', workspace, paths]); publishHandover.push({ workspace, paths }); }, take: () => publishHandover.shift() ?? null },
  service: () => publishService,
  sessions: { get: effect('sessionGet'), revoke: effect('revoke') },
  moveRefusal: policy.moveRefusal, normalizeRelative: policy.normalizeRelative, samePath: policy.samePath, tableMetaMove: policy.tableMetaMove,
  fileKind: policy.fileKind, walkWorkspace: () => ({ files: ['inside.md'] }), setTimeout,
  fs: {
    existsSync: (file) => (exists ? exists(file) : !missing),
    mkdirSync: effect('mkdir'),
    promises: {
      readFile: async (...args) => { effect('read')(...args); return '# Note'; }, stat: async () => stat,
      // notes:read opens one handle for the size check and the read.
      open: async (file) => ({
        stat: async () => stat,
        readFile: async (...args) => { effect('read')(file, ...args); return '# Note'; },
        read: async (buffer) => ({ bytesRead: 0, buffer }),
        close: async () => {},
      }),
      rename: async (from, to) => { renamed.push([from, to]); },
    },
    statSync: () => stat,
    lstatSync: () => { if (lstatError) throw lstatError; return stat; },
    readFileSync: () => { effects.push(['imageRead']); return Buffer.from('image'); },
    unlinkSync: (file) => removed.push(file),
  },
});
context.deps = { getRepoRoot: (event) => context.checkEntry(event)?.repo ?? null, target: (...args) => context.plainTarget(...args), occupied: () => false };
context.openSafe = (_root, file) => context.fs.promises.open(file);
context.mkdirSafeSync = (_root, dir) => context.fs.mkdirSync(dir, { recursive: true });
context.unlinkSafeSync = (_root, file) => context.fs.unlinkSync(file);
context.renameSafe = (_root, from, to) => context.fs.promises.rename(from, to);
vm.runInContext(outputText + '\nglobalThis.checkEntry = entryOf; globalThis.plainTarget = syncTarget;', context);
assert.equal(handlers.size, calls.length, 'every registration has a unique tested channel');
// Valid argument specimens, including explicit no-argument contracts. Adding a
// channel requires choosing its contract here, even if it happens to fail closed.
const contracts = {
  'window:chrome-state': [], 'window:toggle-fullscreen': [], 'window:open-page': ['appearance'],
  'window:opener-workspace': [], 'window:set-overlay-colors': [{ color: '#ffffff', symbolColor: '#000000' }],
  'settings:get': ['test'], 'settings:set': ['test', 'value'],
  'settings:set-secret': ['provider', 'apiKey', 'secret'], 'settings:has-secret': ['provider', 'apiKey'],
  'repository:get-current': [], 'repository:list-recent': [], 'repository:create': [], 'repository:open': [],
  'repository:switch': ['/workspace'], 'repository:set-name': ['/workspace', 'Name'],
  'repository:activity': [], 'repository:set-activity': [true], 'repository:writable': ['note.md'],
  'board:import-image': ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII='],
  'board:image-data': ['image.png'], 'board:export-pdf': ['board', ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB']],
  'repository:remove': ['/workspace'], 'repository:reveal': ['/workspace'],
  'templates:list': [], 'templates:create': ['starter'],
  'notes:list': [], 'workspace:entries': [], 'workspace:file-base': [], 'workspace:reveal': ['note.md'],
  'notes:read': ['note.md'], 'notes:write': ['note.md', 'content', 'a'.repeat(64)], 'notes:delete': ['note.md'],
  'journal:list': ['note.md'], 'journal:restore': ['123-entry'], 'notes:create-section': ['folder'], 'notes:get-dir': [],
  'workspace:rename': ['note.md', 'renamed.md'], 'notes:write-links': [[{ path: 'note.md', content: '[[Linked]]' }]],
  'cookies:import-chrome': ['example.com'],
  'terminal:spawn': [{ key: 'default', cols: 80, rows: 24 }], 'terminal:history': [7],
  'terminal:write': [7, 'text'], 'terminal:resize': [7, 80, 24], 'terminal:windows-pty': [], 'terminal:kill': [7],
  'ai:complete': [{ provider: 'openai', model: 'test', system: 'test', messages: [{ role: 'user', content: 'hello' }] }],
  'plugin:net-request': [{ url: 'https://example.com', method: 'GET', headers: { accept: 'text/plain' }, body: '' }],
  'notes:log-error': [{ phase: 'test', error_message: 'test', stack_trace: '', remediation_step: '' }],
  'diagnostics:open-logs': [],
  'htmx-views:open': ['view.html', 'dark'], 'htmx-views:approve': ['view.html', 'a'.repeat(64)],
  'htmx-views:close': ['session-id'], 'htmx-views:reset-approval': ['view.html'], 'htmx-views:list-trusted': [],
  'publish:targets': [], 'publish:target-save': [{ kind: 'netlify', site: 'site' }], 'publish:target-delete': ['netlify'],
  'publish:token-save': ['netlify', 'token'], 'publish:token-clear': ['netlify'], 'publish:test-connection': ['netlify'],
  'publish:preview': ['/recent', 'netlify', true], 'publish:publish': ['/recent', 'netlify', 'a'.repeat(64)], 'publish:unpublish': ['/recent', 'netlify', 'c'.repeat(32)],
  'publish:deployments': ['/recent'], 'publish:selection': [],
  // A workspace window may only name its own notes for Settings to highlight.
  'workspace:publish-select': [['note.md']],
  // Sync: the Settings window only (it loads no plugins).
  'sync:provider-list': [], 'sync:provider-compare': ['/recent', 'note (1).md'],
  'sync:provider-resolve': ['/recent', 'note (1).md', 'note.md', 'mine', 'a'.repeat(64), 'b'.repeat(64)],
  'sync:available': [], 'sync:status': [], 'sync:list': [], 'sync:setup': ['/recent'], 'sync:confirm': ['/recent', 'ABCD-EFGH-JK'], 'sync:cancel': ['/recent'],
  'conflicts:list': [], 'conflicts:compare': ['note (conflict, dev, 2026-12-15 abcd1234).md'],
  'conflicts:keep-copy': ['note (conflict, dev, 2026-12-15 abcd1234).md'], 'conflicts:keep-original': ['note (conflict, dev, 2026-12-15 abcd1234).md'],
  'webdav:setup': ['/recent', { url: 'https://example.com/dav/' }, { username: 'user', password: 'secret' }], 'webdav:now': [],
  // Opens a TLS handshake to a host the sender names: Settings only, and it returns only the server key's pin.
  'webdav:fingerprint': ['/recent', { url: 'https://example.com/dav/' }],
  'plain-cloud:connect': ['/recent', { provider: { kind: 'dropbox', clientId: 'dropbox123456' }, folder: 'Project' }],
  'sync:join': ['/recent', 'recovery key'], 'sync:now': ['/recent'], 'sync:approve': ['/recent', 'a'.repeat(64)],
  'sync:clear-alarm': ['/recent'], 'sync:disable': ['/recent'],
  'sync:pair-new': ['/recent', 'start'], 'sync:pair-add': ['/recent', 'accept', 'a'.repeat(32)],
  'sync:devices': ['/recent'], 'sync:remove-device': ['/recent', 'b'.repeat(32), 'recovery key'],
  // S3 (S2b): the key is write-only; the location is checked in main.
  'sync:s3-save-key': ['/recent', { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' }], 'sync:s3-clear-key': ['/recent'],
  'sync:s3-test': ['/recent', { kind: 's3', endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'bucket' }],
  // OneDrive/Dropbox (P3c): tokens never cross IPC; a Neuron Server's enrolment token goes one way.
  'sync:oauth-sign-in': ['/recent', { kind: 'graph', clientId: '11111111-2222-3333-4444-555555555555' }], 'sync:oauth-sign-out': ['/recent'],
  'sync:neuron-enroll': ['/recent', { kind: 'neuron', endpoint: 'https://neuron.example.test' }, 'a'.repeat(96)],
  'sync:store-test': ['/recent', { kind: 'neuron', endpoint: 'https://neuron.example.test' }],
};
assert.deepEqual([...handlers.keys()].sort(), Object.keys(contracts).sort(), 'new handlers need a security contract');
assert.equal(context.checkEntry({ sender, senderFrame: mainFrame }), entry);
for (const event of [
  { sender, senderFrame: {} }, // iframe in the privileged webContents
  { sender, senderFrame: null },
  { sender },
  { sender: { id: 2, mainFrame }, senderFrame: mainFrame }, // view/browser webview
  { sender: { id: 1, mainFrame }, senderFrame: mainFrame }, // identity, not just an id
]) assert.equal(context.checkEntry(event), null);
destroyed = true;
assert.equal(context.checkEntry({ sender, senderFrame: mainFrame }), null);
destroyed = false;

// Missing dependencies intentionally throw if a denied handler reaches privileged work.
let refused = 0;
for (const event of [
  { sender, senderFrame: {} }, { sender, senderFrame: null }, { sender },
  { sender: { id: 2, mainFrame }, senderFrame: mainFrame },
  { sender: { id: 1, mainFrame }, senderFrame: mainFrame },
]) {
  for (const [name, handler] of handlers) {
    if (name === 'terminal:spawn') await assert.rejects(async () => handler(event, ...contracts[name]), /only available to app windows/);
    else {
      const result = await handler(event, ...contracts[name]);
      assert.notEqual(result?.success, true, name);
      if (name === 'workspace:file-base') assert.equal(event.returnValue, null);
    }
    refused++;
  }
}
assert.equal(writes.length, 0, 'denied IPC never writes files');
assert.equal(removed.length, 0, 'denied IPC never deletes files');
assert.equal(captures, 0, 'denied IPC never journals files');
assert.equal(effects.length, 0, 'denied IPC never reaches privileged dependencies');
assert.equal(revealed.length, 0);

const save = handlers.get('notes:write');
const event = { sender, senderFrame: mainFrame };
// A second legitimate app window passes entryOf, but cannot use our pty id.
const otherFrame = {};
const otherSender = { id: 2, mainFrame: otherFrame };
appWindows.set(2, { window: { webContents: otherSender, isDestroyed: () => false }, repo: '/other', kind: 'workspace' });
const otherEvent = { sender: otherSender, senderFrame: otherFrame };
assert.ok(context.checkEntry(otherEvent));
for (const name of ['terminal:write', 'terminal:resize', 'terminal:kill', 'terminal:history']) {
  const before = effects.length;
  const result = await handlers.get(name)(otherEvent, ...contracts[name]);
  assert.equal(result, name === 'terminal:history' ? '' : undefined, name);
  assert.equal(effects.length, before, `${name}: another window cannot touch the pty`);
  assert.ok(context.ptys.has(7), `${name}: the owner's pty survives`);
}
assert.equal(await handlers.get('terminal:history')(event, 7), 'history');
await handlers.get('terminal:write')(event, 7, 'owned');
await handlers.get('terminal:resize')(event, 7, 90, 30);
assert.deepEqual(effects.splice(0), [['ptyWrite', 'owned'], ['ptyResize', 90, 30]]);
let davCalls = 0;
context.mirrorHosts.set(policy.folderKey('/workspace'), { host: { pass: async () => { davCalls++; return { state: 'idle' }; } } });
assert.equal((await handlers.get('webdav:now')(event)).success, true);
assert.equal((await handlers.get('webdav:now')(event, '/other')).success, false);
assert.equal((await handlers.get('webdav:now')(otherEvent)).success, false);
entry.kind = 'settings';
assert.equal((await handlers.get('webdav:now')(event)).success, false);
entry.kind = 'workspace';
assert.equal(davCalls, 1);
appWindows.delete(2);
context.mirrorHosts.clear();
const assertFailure = (name, result) => {
  if (name === 'settings:get') assert.equal(result, null, name);
  else if (name === 'settings:has-secret') assert.equal(result, false, name);
  else if (name === 'terminal:history') assert.equal(result, '', name);
  else if (['window:set-overlay-colors', 'terminal:write', 'terminal:resize', 'terminal:kill'].includes(name)) assert.equal(result, undefined, name);
  else if (name === 'notes:read') assert.match(result, /^Error:/, name);
  else if (name === 'journal:list') assert.equal(result.length, 0, name);
  else if (name === 'templates:create') assert.equal(typeof result.error, 'string', name);
  else if (name === 'htmx-views:open') assert.equal(result.status, 'error', name);
  else if (name === 'board:image-data' || name === 'board:import-image') assert.equal(result, null, name);
  else if (name === 'repository:writable') assert.equal(result, false, name);
  else if (name === 'sync:provider-list') assert.equal(result.length, 0, name);
  else if (name === 'sync:list') assert.equal(result.length, 0, name);
  else if (name === 'sync:available') assert.equal(result, false, name);
  else if (name === 'sync:status') assert.equal(result, null, name);
  else assert.equal(result?.success, false, name);
};
let badTypes = 0;
async function rejectArgs(name, args, senderEvent = event) {
  const before = [writes.length, removed.length, effects.length, revealed.length, captures, JSON.stringify(settings)];
  if (name === 'terminal:spawn') await assert.rejects(async () => handlers.get(name)(event, ...args), /Invalid terminal options/);
  else assertFailure(name, await handlers.get(name)(senderEvent, ...args));
  assert.deepEqual([writes.length, removed.length, effects.length, revealed.length, captures, JSON.stringify(settings)], before, `${name}: no side effects`);
  badTypes++;
}
// A workspace window -- where renderer plugins run -- cannot drive sync at all, even with valid arguments.
for (const name of Object.keys(contracts).filter((n) => n.startsWith('sync:') || n.startsWith('publish:') || n === 'webdav:setup' || n === 'webdav:fingerprint' || n === 'plain-cloud:connect')) await rejectArgs(name, contracts[name]);
// Exercise WebDAV input validation as an authorized Settings sender, before any network or keychain work.
entry.kind = 'settings';
for (const args of [
  ['/unknown', contracts['plain-cloud:connect'][1]],
  ['/recent', { ...contracts['plain-cloud:connect'][1], folder: '../private' }],
  ['/recent', { ...contracts['plain-cloud:connect'][1], provider: { kind: 'dropbox', clientId: 'dropbox123456', apiOrigin: 'http://127.0.0.1:3000' } }],
  [...contracts['plain-cloud:connect'], 'extra'],
]) await rejectArgs('plain-cloud:connect', args);
for (const args of [
  ['/unknown', contracts['webdav:fingerprint'][1]],
  ['/recent', { url: 'https://example.com/dav/', spkiPin: 'A'.repeat(43) + '=' }],
  ['/recent', { url: 'http://example.com/dav/' }],
  ['/recent', { url: 'https://example.com/dav/', extra: true }],
  ['/recent', 'https://example.com/dav/'],
  [...contracts['webdav:fingerprint'], 'extra'],
]) await rejectArgs('webdav:fingerprint', args);
// An untrusted certificate returns its pin to confirm; a trusted one (or loopback http) returns null. Nothing else.
const fingerprint = async (...args) => JSON.parse(JSON.stringify(await handlers.get('webdav:fingerprint')(event, ...args)));
assert.deepEqual(await fingerprint(...contracts['webdav:fingerprint']), { success: true, fingerprint: discovered.pin });
assert.deepEqual(effects.splice(0), [['discoverSpki', 'https://example.com/dav/']]);
discovered = { ...discovered, trusted: true };
assert.deepEqual(await fingerprint(...contracts['webdav:fingerprint']), { success: true, fingerprint: null });
assert.equal(effects.splice(0).length, 1);
assert.deepEqual(await fingerprint('/recent', { url: 'http://127.0.0.1:8080/dav/' }), { success: true, fingerprint: null });
assert.equal(effects.length, 0, 'loopback http needs no handshake');
// A pin with plain http is refused: it would never be checked.
assert.match((await handlers.get('webdav:setup')(event, '/recent', { url: 'http://127.0.0.1:8080/dav/', spkiPin: 'A'.repeat(43) + '=' }, { username: 'u', password: 'p' })).error, /HTTPS/);
for (const args of [
  ['/unknown', ...contracts['webdav:setup'].slice(1)],
  ['/recent', { url: 'http://example.com/' }, { username: 'u', password: 'p' }],
  ['/recent', { url: 'https://example.com/', extra: true }, { username: 'u', password: 'p' }],
  ['/recent', { url: 'https://example.com/', spkiPin: discovered.pin, certificatePem: discovered.certificatePem }, { username: 'u', password: 'p' }],
  ['/recent', { url: 'https://example.com/' }, { username: 'u:bad', password: 'p' }],
  [...contracts['webdav:setup'], 'extra'],
]) await rejectArgs('webdav:setup', args);
assert.match((await handlers.get('webdav:setup')(event, '/recent', { url: 'http://example.com/' }, { username: 'u', password: 'p' })).error, /HTTPS/);
assert.match((await handlers.get('webdav:setup')(event, '/recent', { url: 'https://example.com/' }, { username: 'u:bad', password: 'p' })).error, /username/);
for (const bad of [null, undefined, 42, true, {}, [], 'bad']) {
  const invalidTarget = await handlers.get('webdav:setup')(event, '/recent', bad, contracts['webdav:setup'][2]);
  assert.match(invalidTarget.error, /WebDAV|URL/);
  const invalidCredentials = await handlers.get('webdav:setup')(event, '/recent', contracts['webdav:setup'][1], bad);
  assert.match(invalidCredentials.error, /username|password/);
}
// Settings receives the running mirror's status and conflict paths in the existing list.
context.listedWorkspaces = dirs => dirs.map(dir => ({ dir }));
context.isInstallWorkspace = () => false;
context.isFolder = () => true;
context.s3Keys = () => ({ has: () => false });
context.OAuthTokens = { signedIn: () => null };
context.app = { getPath: () => '/data' };
const davKey = policy.folderKey('/recent');
settings.sync = { workspaces: { [davKey]: { kind: 'webdav', target: { url: 'https://example.com/dav/' }, label: 'Device' } } };
context.mirrorHosts.set(davKey, { host: { current: () => ({ state: 'idle', conflictFiles: ['note (conflict, Device, date).md'] }), pass: async () => ({ state: 'idle' }) } });
const davRow = (await handlers.get('sync:list')(event))[0];
assert.equal(davRow.storeKind, 'webdav');
assert.equal(davRow.status.conflictFiles[0], 'note (conflict, Device, date).md');
assert.equal((await handlers.get('sync:now')(event, '/recent')).success, true);
assert.equal((await handlers.get('sync:now')(event, '/recent', 'extra')).success, false);
const davDrain = Promise.withResolvers();
context.mirrorDrains = new Map([[davKey, davDrain.promise]]);
context.saveSyncConfig = (dir, config) => dir === '/recent' && config === null;
context.reconcileSync = () => {};
let disabled = false;
const disableDav = handlers.get('sync:disable')(event, '/recent').then(result => {
  disabled = true;
  return result;
});
await new Promise(setImmediate);
assert.equal(disabled, false, 'Turn off waits for the active mirror pass');
davDrain.resolve();
assert.equal((await disableDav).success, true);
context.mirrorDrains.clear();
effects.splice(0);
context.mirrorHosts.clear(); delete settings.sync;
entry.kind = 'workspace';
const settingsSender = { id: 8, mainFrame: {}, send: effect('settingsChanged') };
const settingsEvent = { sender: settingsSender, senderFrame: settingsSender.mainFrame };
appWindows.set(8, { window: { webContents: settingsSender, isDestroyed: () => false }, kind: 'settings', repo: null });
const wrongTypes = [null, undefined, 42, true, {}, [], ['text'], new Date(), new Uint8Array([1])];
for (const [name, args] of Object.entries(contracts)) {
  for (let index = 0; index < args.length; index++) {
    if (name === 'settings:set' && index === 1) continue; // value is intentionally unknown, not a string contract
    for (const bad of wrongTypes) {
      if (typeof args[index] === typeof bad && ['number', 'boolean'].includes(typeof bad)) continue;
      if (name === 'repository:writable' && bad === undefined) continue;
      if (typeof args[index] === 'object' && bad && !Array.isArray(bad) && Object.getPrototypeOf(bad) === Object.prototype) continue;
      if (bad === undefined && ['terminal:spawn', 'journal:list'].includes(name)) continue;
      if (bad === undefined && name === 'htmx-views:open' && index === 1) continue;
      if (bad === undefined && name === 'notes:write' && index === 2) continue; // no base: nothing compared (a new file)
      const invalid = [...args]; invalid[index] = bad;
      await rejectArgs(name, invalid, name === 'settings:set-secret' ? settingsEvent : event);
    }
    if (typeof args[index] === 'object' || typeof args[index] === 'number') {
      const invalid = [...args]; invalid[index] = 'wrong';
      await rejectArgs(name, invalid);
    }
  }
}
// Publish, from the Settings window: every argument is checked before the service sees it, and
// only a workspace on the recent list is named. (Above, a workspace sender is refused outright.)
{
  entry.kind = 'settings';
  const publishNames = Object.keys(contracts).filter((n) => n.startsWith('publish:'));
  for (const name of publishNames) {
    const args = contracts[name];
    for (let index = 0; index < args.length; index++) {
      for (const bad of wrongTypes) {
        if (bad === args[index] || (typeof args[index] === 'object' && bad && !Array.isArray(bad) && Object.getPrototypeOf(bad) === Object.prototype)) continue;
        const invalid = [...args]; invalid[index] = bad;
        await rejectArgs(name, invalid);
      }
    }
  }
  for (const [name, args] of [
    ['publish:preview', ['/elsewhere', 'netlify', true]], ['publish:preview', ['/recent', 'github', true]], ['publish:preview', ['/recent', '__proto__', false]],
    ['publish:publish', ['/recent', 'netlify', 'A'.repeat(64)]], ['publish:publish', ['/recent', 'netlify', 'a'.repeat(63)]], ['publish:publish', ['/elsewhere', 'netlify', 'a'.repeat(64)]],
    ['publish:unpublish', ['/recent', 'netlify', '../'.repeat(10) + 'ab']], ['publish:unpublish', ['/recent', 'netlify', 'C'.repeat(32)]], ['publish:unpublish', ['/elsewhere', 'netlify', 'c'.repeat(32)]],
    ['publish:deployments', ['/elsewhere']], ['publish:token-save', ['netlify', '']], ['publish:token-save', ['netlify', 'x'.repeat(16385)]],
    ['publish:token-save', ['s3', 'credentials']], ['publish:token-save', ['s3', 'credentials', 'https://example.test']],
    ['publish:preview', ['all-deployments', 'netlify', false]], ['publish:publish', ['all-deployments', 'netlify', 'a'.repeat(64)]],
    ['publish:unpublish', ['all-deployments', 'netlify', 'c'.repeat(32), 'secret']], ['publish:unpublish', ['/recent', 's3', 'c'.repeat(32), {}]],
    ['publish:target-delete', ['constructor']], ['publish:test-connection', ['github']], ['publish:target-save', [[{ kind: 'netlify', site: 'site' }]]],
  ]) await rejectArgs(name, args);
  // Valid calls reach the service once each, with the workspace main found in the recent list.
  for (const name of publishNames.filter((n) => n !== 'publish:selection')) {
    const before = effects.length;
    const result = await handlers.get(name)(event, ...contracts[name]);
    assert.equal(result.success, true, name);
    const reached = effects.splice(before);
    assert.equal(reached.length, 1, `${name} reaches the service once`);
    if (contracts[name][0] === '/recent') assert.equal(reached[0][1], '/recent', `${name} names the known workspace`);
  }
  assert.equal((await handlers.get('publish:deployments')(event, 'all-deployments')).success, true);
  assert.deepEqual(effects.pop(), ['publishDeployments', null]);
  assert.equal((await handlers.get('publish:unpublish')(event, 'all-deployments', 's3', 'c'.repeat(32), 'credentials')).success, true);
  assert.deepEqual(effects.pop(), ['publishUnpublish', null, 's3', 'c'.repeat(32), 'credentials']);
  assert.equal(JSON.stringify(await handlers.get('publish:publish')(event, ...contracts['publish:publish'])), JSON.stringify({ success: true, url: 'https://site.example/', ref: 'c'.repeat(32) }));
  effects.splice(-1);
  // The hand-over: Settings cannot name notes; a workspace window names its own workspace's, once.
  assert.equal((await handlers.get('workspace:publish-select')(event, ['note.md'])).success, false, 'Settings cannot set a selection');
  // The handlers run in another realm: compare as JSON.
  const takeSelection = async () => JSON.stringify(await handlers.get('publish:selection')(event));
  assert.equal(await takeSelection(), JSON.stringify({ success: true, workspace: null, paths: [] }));
  entry.kind = 'workspace';
  assert.equal((await handlers.get('publish:selection')(event)).success, false, 'a workspace window cannot read the selection');
  for (const bad of [['../outside.md'], ['/abs.md'], ['C:/abs.md'], ['a\\b.md'], ['note.txt'], ['.'], [''], Array(10001).fill('a.md')]) await rejectArgs('workspace:publish-select', [bad]);
  assert.equal((await handlers.get('workspace:publish-select')(event, ['docs/note.md', 'docs/note.md'], '/elsewhere')).success, true);
  assert.deepEqual(effects.splice(-1), [['publishSelect', '/workspace', ['docs/note.md']]], 'the selection is for the sender\'s own workspace');
  entry.kind = 'settings';
  assert.equal(await takeSelection(), JSON.stringify({ success: true, workspace: '/workspace', paths: ['docs/note.md'] }));
  assert.equal(await takeSelection(), JSON.stringify({ success: true, workspace: null, paths: [] }), 'handed over once');
  entry.kind = 'workspace';
}
for (const name of ['window:set-overlay-colors', 'ai:complete', 'plugin:net-request', 'notes:log-error']) await rejectArgs(name, [{}]);
for (const base of ['', 'not-a-hash', 'A'.repeat(64), 'a'.repeat(63)]) await rejectArgs('notes:write', ['note.md', 'content', base]);
for (const bad of [NaN, Infinity, '80', null]) {
  await rejectArgs('terminal:spawn', [{ cols: bad }]);
  await rejectArgs('terminal:resize', [7, bad, 24]);
}
// Object members must also be validated before side effects, not silently dropped.
for (const name of ['window:set-overlay-colors', 'terminal:spawn', 'ai:complete', 'plugin:net-request', 'notes:log-error']) {
  const valid = contracts[name][0];
  for (const key of Object.keys(valid)) {
    await rejectArgs(name, [{ ...valid, [key]: null }]);
    if (key !== 'headers') await rejectArgs(name, [{ ...valid, [key]: {} }]);
  }
}
await rejectArgs('plugin:net-request', [{ ...contracts['plugin:net-request'][0], headers: { accept: 42 } }]);
await rejectArgs('ai:complete', [{ ...contracts['ai:complete'][0], messages: [{ role: 'user', content: 42 }] }]);
for (const key of ['__proto__', 'constructor', 'prototype']) {
  for (const [name, args] of [
    ['settings:get', [key]], ['settings:set', [key, 'value']],
    ['settings:set-secret', [key, 'apiKey', 'value']], ['settings:set-secret', ['provider', key, 'value']],
    ['settings:has-secret', [key, 'apiKey']], ['settings:has-secret', ['provider', key]],
    ['repository:set-name', [key, 'Name']],
  ]) await rejectArgs(name, args, name === 'settings:set-secret' ? settingsEvent : event);
}

// Exercise the new contracts from their authorized windows, including the real
// file and conflict validators, and reject other legitimate window kinds.
{
  const root = realFs.mkdtempSync(path.join(tmpdir(), 'neuron-contract-'));
  const previousSettings = settings;
  try {
    entry.repo = root;
    settings = { repositories: { recent: [root] } };
    const connectors = { local: { endpoint: 'http://localhost:11434/v1' } };
    const set = handlers.get('settings:set');
    const secret = handlers.get('settings:set-secret');
    assert.equal((await set(settingsEvent, 'connectors', connectors)).success, true);
    assert.deepEqual(settings.connectors, connectors);
    assert.equal((await secret(settingsEvent, 'provider', 'apiKey', 'value')).success, true);
    assert.equal(settings.__secrets.provider.apiKey, 'encrypted:value');
    const before = [JSON.stringify(settings), effects.length];
    for (const result of [
      await set(event, 'connectors', {}),
      await secret(event, 'local', 'apiKey', 'other'),
      await secret(event, 'provider', 'apiKey', ''),
    ]) assert.deepEqual(JSON.parse(JSON.stringify(result)), { success: false, error: 'Change this in Settings.' });
    assert.equal((await set(settingsEvent, 'connectors', { anthropic: { apiKey: 'plain' } })).error, 'Use the secret store for keys.');
    assert.deepEqual([JSON.stringify(settings), effects.length], before, 'refused writes leave connectors and secrets untouched');
    assert.equal((await secret(settingsEvent, 'provider', 'apiKey', '')).success, true);
    assert.equal(Object.hasOwn(settings.__secrets.provider, 'apiKey'), false, 'Settings can clear a secret');

    context.openSettingsOpener = () => root;
    realFs.writeFileSync(path.join(root, 'image.png'), 'image');
    realFs.writeFileSync(path.join(root, 'note.md'), 'mine');
    realFs.writeFileSync(path.join(root, 'note (1).md'), 'theirs');
    const imported = await handlers.get('board:import-image')(event, ...contracts['board:import-image']);
    assert.equal(await handlers.get('board:image-data')(event, imported), contracts['board:import-image'][0]);
    await rejectArgs('board:import-image', ['data:image/svg+xml,<svg/>']);
    assert.equal(await handlers.get('board:image-data')(event, 'image.png'), 'data:image/png;base64,aW1hZ2U=');
    for (const bad of ['../image.png', '.git/config.png', 'note.md', 'https://example.com/a.png']) await rejectArgs('board:image-data', [bad]);
    assert.equal((await handlers.get('board:export-pdf')(event, ...contracts['board:export-pdf'])).success, true);
    effects.splice(0);
    for (const args of [['../board', contracts['board:export-pdf'][1]], ['board', []], ['board', ['data:image/png;base64,invalid']]]) await rejectArgs('board:export-pdf', args);
    for (const name of ['board:import-image', 'board:image-data', 'board:export-pdf', 'repository:writable']) await rejectArgs(name, contracts[name], settingsEvent);
    assert.equal(await handlers.get('repository:writable')(event), true);
    assert.equal(await handlers.get('repository:writable')(event, 'note.md'), true);
    await rejectArgs('repository:writable', ['../outside']);
    assert.equal((await handlers.get('repository:activity')(event)).enabled, false);
    assert.equal((await handlers.get('repository:set-activity')(event, true)).success, true);
    assert.equal((await handlers.get('repository:activity')(settingsEvent)).enabled, true);
    assert.equal((await handlers.get('repository:set-activity')(settingsEvent, false)).success, true);
    effects.splice(0);
    assert.equal((await handlers.get('sync:provider-list')(settingsEvent)).length, 1);
    const comparison = await handlers.get('sync:provider-compare')(settingsEvent, root, 'note (1).md');
    assert.equal(comparison.success, true);
    assert.equal(comparison.comparison.mine, 'mine');
    assert.equal(comparison.comparison.theirs, 'theirs');
    const resolution = [root, 'note (1).md', 'note.md', 'mine', comparison.comparison.mineHash, comparison.comparison.theirsHash];
    for (const name of ['sync:provider-compare', 'sync:provider-resolve']) {
      const valid = name.endsWith('compare') ? resolution.slice(0, 2) : resolution;
      for (let i = 0; i < valid.length; i++) {
        const bad = [...valid]; bad[i] = null;
        await rejectArgs(name, bad, settingsEvent);
      }
      await rejectArgs(name, ['/unknown', ...valid.slice(1)], settingsEvent);
    }
    for (const [index, bad] of [[1, '../outside.md'], [2, '../outside.md'], [3, 'invalid'], [4, 'invalid'], [5, 'invalid']]) {
      const args = [...resolution]; args[index] = bad;
      await rejectArgs('sync:provider-resolve', args, settingsEvent);
    }
    await rejectArgs('sync:provider-compare', [root, '../outside.md'], settingsEvent);
    assert.equal(realFs.readFileSync(path.join(root, 'note.md'), 'utf8'), 'mine');
    assert.equal(realFs.readFileSync(path.join(root, 'note (1).md'), 'utf8'), 'theirs');
    context.writeJournal = { capturePreImage: () => ({ status: 'captured' }) };
    assert.equal((await handlers.get('sync:provider-resolve')(settingsEvent, ...resolution)).success, true);
    assert.equal(realFs.existsSync(path.join(root, 'note (1).md')), false);
  } finally {
    entry.repo = '/workspace'; settings = previousSettings; appWindows.delete(8);
    effects.splice(0);
    realFs.rmSync(root, { recursive: true, force: true });
  }
}

// All workspace-relative handlers exercise the real lexical AND realpath policy.
const pathHandlers = ['workspace:reveal', 'notes:read', 'notes:write', 'notes:delete', 'notes:create-section',
  'journal:list', 'htmx-views:open', 'htmx-views:approve', 'htmx-views:reset-approval', 'workspace:rename'];
const temp = realFs.mkdtempSync(path.join(tmpdir(), 'neuron-main-guards-'));
try {
  const repo = path.join(temp, 'workspace');
  const outside = path.join(temp, 'outside');
  realFs.mkdirSync(repo); realFs.mkdirSync(outside);
  realFs.mkdirSync(path.join(repo, '.git'));
  const hostile = ['../outside/note.md', 'sub/../note.md', '/etc/passwd', '.git/config', '.GIT\\hooks\\pre-commit', '.git. /config'];
  // Drive, UNC and device-name rules are Windows rules; elsewhere those are legal names.
  if (process.platform === 'win32') {
    hostile.push('C:\\outside\\note.md', '\\\\server\\share\\note.md', 'CON', 'NUL', 'COM1', 'aux.txt', 'file.md:stream', 'file.md.', 'dir /file.md');
  }
  for (const [name, target] of [['escape', outside], ['gitlink', path.join(repo, '.git')]]) {
    realFs.symlinkSync(target, path.join(repo, name), process.platform === 'win32' ? 'junction' : 'dir');
    hostile.push(`${name}/file.md`, `${name}/new/file.md`);
  }
  entry.repo = repo;
  checkRealPaths = true;
  for (const name of pathHandlers) {
    for (const bad of hostile) await rejectArgs(name, [bad, ...contracts[name].slice(1)]);
  }
  // A rename's destination and every rewritten note are guarded the same way.
  for (const bad of hostile) {
    await rejectArgs('workspace:rename', ['note.md', bad]);
    await rejectArgs('notes:write-links', [[{ path: 'note.md', content: 'ok' }, { path: bad.endsWith('.md') ? bad : bad + '/x.md', content: 'x' }]]);
  }
  assert.equal(renamed.length, 0, 'a refused rename moves nothing');
} finally {
  entry.repo = '/workspace'; checkRealPaths = false;
  realFs.rmSync(temp, { recursive: true, force: true });
}

// Reveal and switch accept only existing current/recent/open workspaces, including aliases.
const previousStat = stat;
stat = { isDirectory: () => true };
const switchRepo = handlers.get('repository:switch');
const beforeSwitch = effects.length;
assert.deepEqual(JSON.parse(JSON.stringify(await switchRepo(event, '/unrelated'))),
  { success: false, error: 'Open that folder with Open workspace first.' });
assert.equal(effects.length, beforeSwitch, 'an existing unknown folder is never opened');
for (const dir of ['/current', '/recent', '/recent/', '/workspace', '/workspace/']) {
  assert.equal((await handlers.get('repository:reveal')(event, dir)).success, true);
  assert.equal(revealed.at(-1), dir);
  assert.equal((await switchRepo(event, dir)).success, true);
  assert.deepEqual(effects.pop(), ['openWorkspace', dir, entry]);
}
await rejectArgs('repository:reveal', ['/unrelated']);
missing = true;
await rejectArgs('repository:reveal', ['/recent']);
await rejectArgs('repository:switch', ['/recent']);
missing = false;
stat = previousStat;

// Notes and documents are statted before reading: exactly 25 MiB is read, one
// byte over is refused unread (2A).
const LIMIT = policy.NOTE_READ_LIMIT;
assert.equal(LIMIT, 25 * 1024 * 1024);
stat = { size: LIMIT + 1, isFile: () => true };
let before = effects.length;
assert.equal(await handlers.get('notes:read')(event, 'big.md'), policy.TOO_LARGE_TO_OPEN);
assert.equal(policy.TOO_LARGE_TO_OPEN, 'Error: This file is too large to open in Neuron (over 25 MB).');
assert.equal(effects.length, before, 'a note over the limit is not read');
stat = { size: LIMIT, isFile: () => true };
assert.equal(await handlers.get('notes:read')(event, 'big.md'), '# Note');
assert.equal(effects.at(-1)[0], 'read');
// Nothing over the limit is written, and nothing is written over a file past it.
before = writes.length;
const huge = 'x'.repeat(LIMIT + 1);
const refusedSave = (result) => result.success === false && result.error === policy.TOO_LARGE_TO_SAVE;
assert.ok(refusedSave(await handlers.get('notes:write')(event, 'big.md', huge)));
assert.ok(refusedSave(await handlers.get('notes:write')(event, 'big.md', 'é'.repeat(LIMIT / 2 + 1))), 'counted in UTF-8 bytes');
stat = { size: LIMIT + 1, isFile: () => true };
assert.equal((await handlers.get('notes:write')(event, 'big.md', 'small')).success, false);
assert.equal(writes.length, before);
assert.equal(captures, 0, 'a refused save is not journaled');
stat = { size: 1, isFile: () => true, isDirectory: () => false };
assert.equal(await handlers.get('settings:get')(event, 'toString'), null, 'inherited settings are not exposed');

// Folder deletion neither journals nor unlinks; missing remains successful.
stat = { isDirectory: () => true };
await rejectArgs('notes:delete', ['folder']);
assert.equal((await handlers.get('notes:delete')(event, 'folder')).error, 'Use the folder delete for folders.');
stat = { isDirectory: () => false, isFile: () => true };
assert.equal((await handlers.get('notes:delete')(event, 'note.md')).success, true);
assert.equal(captures, 1);
assert.equal(removed.pop(), path.resolve('/workspace', 'note.md'));
lstatError = Object.assign(new Error('missing'), { code: 'ENOENT' });
assert.equal((await handlers.get('notes:delete')(event, 'missing.md')).success, true);
assert.equal(captures, 1);
lstatError = Object.assign(new Error('denied'), { code: 'EACCES' });
await rejectArgs('notes:delete', ['note.md']);
lstatError = null;
// Valid calls still reach their existing contracts after the type checks.
assert.equal((await handlers.get('settings:set')(event, 'pluginstore:example:state', { enabled: true })).success, true);
assert.equal(settings['pluginstore:example:state'].enabled, true);
// Which HTML views are trusted is main's to write (7B): a renderer cannot trust a view nobody saw.
await rejectArgs('settings:set', ['htmxViewApprovals', { '/workspace::view.html': { contentHash: 'a'.repeat(64), grantedAt: 'now' } }]);
// P0-2: a key with no rule, a main-only key, and a value that does not fit its key all write nothing.
{
  const refusal = async (key, value) => {
    const before = [JSON.stringify(settings), effects.length];
    const result = await handlers.get('settings:set')(event, key, value);
    assert.equal(result.success, false, key);
    assert.deepEqual([JSON.stringify(settings), effects.length], before, `${key}: nothing is written`);
    return result.error;
  };
  assert.equal(await refusal('example', { enabled: true }), 'Unknown settings key.');
  assert.equal(await refusal('plugins', { enabled: {} }), 'Unknown settings key.', 'the legacy global record is read, never written');
  assert.equal(await refusal('sync', { provider: 'folder', path: '/elsewhere' }), 'Reserved key.');
  assert.equal(await refusal('repositories', { current: '/elsewhere', recent: [] }), 'Reserved key.');
  assert.match(await refusal('layout', { sidebar: 'yes' }), /^Invalid value for settings key "layout": sidebar: /);
  assert.match(await refusal('pluginstore:example:state', 'x'.repeat(64 * 1024)), /"pluginstore:example:state".*limit/);
  assert.equal((await handlers.get('settings:set')(event, 'layout', { sidebar: false })).success, true);
}
// R1: a settings write that fails is not reported as saved, and no other window
// is told to reload it. main.ts's own writeSettings, over a disk that refuses
// the write.
{
  const pick = (name) => statementText(topLevel.find(({ node }) => ts.isFunctionDeclaration(node) && node.name?.text === name));
  const { outputText: writerSource } = ts.transpileModule(`${pick('writeSettingsAtomically')}\n${pick('writeSettings')}\nglobalThis.realWriteSettings = writeSettings;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  const diskWrites = [];
  let diskFails = true;
  const writer = vm.createContext({
    randomBytes, console: { error: () => {} }, settingsFile: () => '/profile/neuron-settings.json', settingsReader: { canWrite: () => true }, settingsCache: { invalidate: () => {} },
    fs: {
      writeFileSync: (file, text) => { if (diskFails) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); diskWrites.push([file, text]); },
      renameSync: () => {}, unlinkSync: () => {},
    },
  });
  vm.runInContext(writerSource, writer);
  const fake = context.writeSettings;
  context.writeSettings = writer.realWriteSettings;
  const sent = [];
  const watcherFrame = {};
  appWindows.set(4, { window: { webContents: { id: 4, mainFrame: watcherFrame, send: (...args) => sent.push(args) }, isDestroyed: () => false }, repo: '/workspace', kind: 'workspace' });
  try {
    for (const [key, value] of [['layout', { sidebar: true }], ['keybindings', { 'palette.open': 'Mod+K' }], ['appearance', { preset: 'paper' }], ['savedLayouts', []]]) {
      assert.equal(policy.checkRendererSetting(key, value).ok, true, `${key}: a value its rule accepts`);
      const result = JSON.parse(JSON.stringify(await handlers.get('settings:set')(event, key, value)));
      assert.deepEqual(result, { success: false, error: 'Could not save the settings file.' }, `${key}: a failed write is not success`);
    }
    assert.deepEqual(sent, [], 'no other window is told to reload a change that was not saved');
    assert.equal(diskWrites.length, 0);
    // The same write on a disk that takes it: saved, and the other windows hear of it.
    diskFails = false;
    assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get('settings:set')(event, 'layout', { sidebar: true }))), { success: true });
    assert.equal(diskWrites.length, 1);
    assert.deepEqual(sent, [['settings:changed', 'layout']]);
  } finally {
    context.writeSettings = fake;
    appWindows.delete(4);
  }
  // The renderer callers that show these settings read the answer instead of assuming it.
  const app = readFileSync(new URL('../../src/renderer/shell/useAppSettings.ts', import.meta.url), 'utf8');
  const savedLayouts = readFileSync(new URL('../../src/renderer/shell/useSavedLayouts.tsx', import.meta.url), 'utf8');
  const layoutHook = readFileSync(new URL('../../src/renderer/shell/useWorkbenchLayout.ts', import.meta.url), 'utf8');
  const settingsApp = readFileSync(new URL('../../src/renderer/features/settings/SettingsApp.tsx', import.meta.url), 'utf8');
  for (const [key, source] of [['layout', layoutHook], ['keybindings', settingsApp], ['appearance', app], ['appearance', settingsApp]]) {
    assert.match(source, new RegExp(`settings\\.set\\('${key}', [^;]*\\.then\\(\\(result\\) => \\{[\\s\\S]{0,200}?result\\.success`), `renderer checks whether '${key}' was saved`);
  }
  assert.match(savedLayouts, /Promise\.all\(\[api\.settings\.set\('savedLayouts', list\), api\.settings\.set\('activeLayoutId', active\)\]\)\.then\(\(results\) => \{\s*const failed = results\.find\(\(result\) => !result\.success\)/,
    'a saved layout that was not saved is taken back off the list');
}
assert.equal((await handlers.get('repository:set-name')(event, '/workspace', '  Work  ')).success, true);
// Kept by folder identity (3C), so another spelling of the folder finds it.
assert.deepEqual(settings.repositories.names, { [policy.folderKey('/workspace')]: 'Work' });
assert.equal((await handlers.get('repository:set-name')(event, '/workspace/', 'Field')).success, true);
assert.deepEqual(settings.repositories.names, { [policy.folderKey('/workspace')]: 'Field' }, 'one name per folder, however it is spelled');
await Promise.all([save(event, 'note.md', 'one'), save(event, 'note.md', 'two')]);
assert.equal(writes.length, 2);
assert.notEqual(writes[0].file, writes[1].file, 'same clock tick still gets independent temporary files');
assert.ok(writes.every(({ file }) => /\.\d+\.123\.[a-f0-9]+\.tmp$/.test(file)));
assert.deepEqual(removed, writes.map(({ file }) => file));

failWrite = true;
assert.equal((await save(event, 'note.md', 'partial')).success, false);
assert.equal(removed.at(-1), writes.at(-1).file, 'partial temp is cleaned after write failure');
failWrite = false;
renameFailures = 2;
attempts = 0;
assert.equal((await save(event, 'note.md', 'retry')).success, true);
assert.equal(attempts, 3, 'transient busy errors still retry');
renameFailures = 6;
attempts = 0;
assert.equal((await save(event, 'note.md', 'fallback')).success, true);
assert.equal(attempts, 6);
assert.equal(writes.at(-1).file, path.resolve('/workspace', 'note.md'));
assert.equal(removed.at(-1), writes.at(-2).file, 'fallback success cleans temp');
renameFailures = 6;
failFallback = true;
assert.equal((await save(event, 'note.md', 'failed fallback')).success, false);
assert.equal(removed.at(-1), writes.at(-2).file, 'fallback failure cleans temp');

// --- workspace:rename (11E) ---------------------------------------------------
const ipc = async (name, ...args) => JSON.parse(JSON.stringify(await handlers.get(name)(event, ...args)));
{
  const call = ipc;
  const fileStat = { size: 1, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
  const folderStat = { size: 0, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false };
  const rename = (from, to) => call('workspace:rename', from, to);
  const full = (relative) => path.resolve('/workspace', relative);
  const capturesBefore = captures;
  stat = fileStat;
  // Never over an existing file.
  exists = () => true;
  let result = await rename('note.md', 'taken.md');
  assert.equal(result.success, false);
  assert.match(result.error, /“taken\.md” already exists there/);
  assert.equal(renamed.length, 0);
  // A folder never into itself, nor a renamed config folder.
  stat = folderStat;
  for (const [from, to] of [['docs', 'docs/inner/docs'], ['docs', 'docs/x']]) {
    result = await rename(from, to);
    assert.deepEqual(result, { success: false, error: 'A folder can’t be moved into itself.' }, `${from} -> ${to}`);
  }
  result = await rename('.neuron', 'settings');
  assert.equal(result.success, false);
  stat = fileStat;
  result = await rename('note.md', '.neuron/note.md');
  assert.equal(result.success, false);
  result = await rename('note.md', 'tool.exe');
  assert.deepEqual(result, { success: false, error: 'Neuron doesn’t rename programs or scripts.' });
  assert.equal(renamed.length, 0, 'every refusal moved nothing');
  assert.equal(captures, capturesBefore, 'and journalled nothing');
  // A rename that is allowed: journalled, moved, and nothing else touched.
  exists = (file) => file === full('note.md');
  assert.deepEqual(await rename('note.md', 'sub/renamed.md'), { success: true });
  assert.deepEqual(renamed.splice(0), [[full('note.md'), full('sub/renamed.md')]]);
  assert.equal(captures, capturesBefore + 1, 'the old path is journalled');
  // A managed CSV's settings go with it.
  exists = (file) => file === full('data.csv') || file === full('.neuron/tables/data.csv.json');
  assert.deepEqual(await rename('data.csv', 'tables/data.csv'), { success: true });
  assert.deepEqual(renamed.splice(0), [[full('data.csv'), full('tables/data.csv')], [full('.neuron/tables/data.csv.json'), full('.neuron/tables/tables/data.csv.json')]]);
  // A folder takes the mirrored settings folder, so every CSV under it.
  stat = folderStat;
  exists = (file) => file === full('docs') || file === full('.neuron/tables/docs');
  assert.deepEqual(await rename('docs', 'archive/docs'), { success: true });
  assert.deepEqual(renamed.splice(0), [[full('docs'), full('archive/docs')], [full('.neuron/tables/docs'), full('.neuron/tables/archive/docs')]]);
  // Case only: allowed although the "target" exists, through a temporary name.
  stat = fileStat;
  exists = () => true;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.deepEqual(await rename('note.md', 'Note.md'), { success: true });
    const moves = renamed.splice(0);
    assert.equal(moves.length, 2);
    assert.equal(moves[0][0], full('note.md'));
    assert.equal(moves[1][1], full('Note.md'));
    assert.match(moves[0][1], /\.tmp$/);
  } else {
    assert.equal((await rename('note.md', 'Note.md')).success, false, 'Linux: another name, and it exists');
  }
  assert.deepEqual(await rename('note.md', 'note.md'), { success: true }, 'the same name is no change');
  assert.equal(renamed.length, 0);
  exists = null; stat = { size: 1, isFile: () => true, isDirectory: () => false };

  // The refusal rules on their own, and the settings mapping.
  assert.equal(policy.moveRefusal('a', 'a/b', true, false), 'A folder can’t be moved into itself.');
  assert.equal(policy.moveRefusal('a', 'ab', true, false), null, 'a sibling that starts the same is fine');
  assert.equal(policy.moveRefusal('A', 'a/x', true, true), 'A folder can’t be moved into itself.', 'case-insensitive where the disk is');
  assert.equal(policy.moveRefusal('A', 'a', true, true), null, 'a case-only folder rename');
  assert.equal(policy.moveRefusal('a.md', 'b/.hidden.md', false, false), 'Names can’t be empty or start with a dot.');
  assert.deepEqual(policy.tableMetaMove('a/t.csv', 'b/t.csv', false), { from: '.neuron/tables/a/t.csv.json', to: '.neuron/tables/b/t.csv.json' });
  assert.equal(policy.tableMetaMove('a/t.md', 'b/t.md', false), null);
  assert.deepEqual(policy.tableMetaMove('a', 'b/a', true), { from: '.neuron/tables/a', to: '.neuron/tables/b/a' });
  assert.equal(policy.tableMetaOf('x/t.csv', false), '.neuron/tables/x/t.csv.json');
  assert.equal(policy.tableMetaOf('x', true), '.neuron/tables/x');
  assert.equal(policy.normalizeRelative('\\a//b/'), 'a/b');
}

// --- notes:write-links: journalled on its own, notes only, never creates ------
{
  const call = ipc;
  const capturesBefore = captures;
  const writesBefore = writes.length;
  missing = false;
  let result = await call('notes:write-links', [{ path: 'a.md', content: 'one' }, { path: 'b.mdx', content: 'two' }]);
  assert.deepEqual(result, { success: true, written: 2 });
  assert.equal(captures, capturesBefore + 2);
  assert.deepEqual(writes.slice(writesBefore).map((w) => w.content), ['one', 'two']);
  result = await call('notes:write-links', [{ path: 'a.md', content: 'x' }, { path: 'data.csv', content: 'y' }]);
  assert.deepEqual(result, { success: false, error: 'Links are rewritten in notes only.' });
  missing = true;
  result = await call('notes:write-links', [{ path: 'gone.md', content: 'x' }]);
  assert.deepEqual(result, { success: false, written: 0 }, 'a note that is not there is not created');
  missing = false;
  assert.equal(writes.length, writesBefore + 2);
}

// --- Secrets (Module 10): write-only from the renderer ----------------------
// Results are built inside the vm; copy them out so deepEqual compares plain values.
const call = async (name, ...args) => JSON.parse(JSON.stringify(await handlers.get(name)(event, ...args)));
// A spy codec: has-secret must answer without it ever decrypting.
let decrypts = 0;
const FAKE_KEY = 'sk-test-FAKE-not-a-real-key-0000';
const spyCodec = { available: true, encrypt: () => assert.fail('nothing here encrypts'), decrypt: () => { decrypts++; return FAKE_KEY; } };
keychain.codec = spyCodec;
const encrypted = { v: 1, enc: Buffer.from('ciphertext').toString('base64') };
settings.__secrets = { anthropic: { apiKey: encrypted }, openai: { apiKey: encrypted }, legacy: { apiKey: 'plain-legacy' } };
settings.connectors = { openai: { model: 'gpt-test', apiKey: 'plain-connector-key' } };
// settings:get never hands back the store, and no other key reaches into it.
assert.equal(await handlers.get('settings:get')(event, '__secrets'), null);
for (const key of Object.keys(settings)) {
  const value = JSON.stringify(await handlers.get('settings:get')(event, key)) ?? '';
  for (const secret of [encrypted.enc, 'plain-legacy', 'plain-connector-key']) assert.ok(!value.includes(secret), `settings:get(${key}) leaks no secret`);
}
assert.equal(decrypts, 0);
// has-secret answers from the saved shape and never decrypts.
assert.equal(await handlers.get('settings:has-secret')(event, 'anthropic', 'apiKey'), true);
assert.equal(await handlers.get('settings:has-secret')(event, 'legacy', 'apiKey'), true, 'an unmigrated key still counts');
assert.equal(await handlers.get('settings:has-secret')(event, 'google', 'apiKey'), false);
assert.equal(await handlers.get('settings:has-secret')(event, 'anthropic', 'token'), false);
assert.equal(await handlers.get('settings:has-secret')(event, 'hasOwnProperty', 'apiKey'), false, 'inherited names are not scopes');
assert.equal(await handlers.get('settings:has-secret')(event, 'anthropic', 'toString'), false, 'inherited names are not fields');
keychain.codec = { ...spyCodec, available: false };
assert.equal(await handlers.get('settings:has-secret')(event, 'anthropic', 'apiKey'), false, 'an encrypted key with no keychain to open it is not usable');
keychain.codec = spyCodec;
assert.equal(decrypts, 0, 'has-secret never decrypts');
// settings:set refuses an apiKey anywhere in any value, and writes nothing.
for (const [key, value] of [
  ['test', { apiKey: FAKE_KEY }],
  ['test', { a: { b: [{ c: { apiKey: FAKE_KEY } }] } }],
  ['pluginstore:p:k', [{ nested: { apiKey: '' } }]],
  ['plugins:/workspace', { enabled: {}, config: { 'ai-claude': { apiKey: FAKE_KEY } } }],
]) {
  const before = JSON.stringify(settings);
  const writesBefore = effects.length;
  assert.deepEqual(await call('settings:set', key, value), { success: false, error: 'Use the secret store for keys.' }, `${key}: ${JSON.stringify(value)}`);
  assert.equal(JSON.stringify(settings), before);
  assert.equal(effects.length, writesBefore, 'nothing is written');
}
assert.equal((await handlers.get('settings:set')(event, 'pluginstore:p:k', { apiKeyHint: 'set it in Settings', note: 'apiKey' })).success, true,
  'the word in a value, or in a longer name, is not a key');

// --- ai:complete ---------------------------------------------------------
ai.generateText = effect('generateText');
for (const provider of ['nope', 'toString', '__proto__', 'constructor']) {
  const result = await call('ai:complete', { provider, messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(result, { success: false, error: `Unknown AI provider "${provider}".` }, provider);
}
assert.deepEqual(await call('ai:complete', { provider: 'openai', messages: [] }), { success: false, error: 'Nothing to send.' });
assert.equal(decrypts, 0, 'a refused request never reads the key');
assert.ok(!effects.some(([name]) => name === 'generateText'), 'nothing reaches the provider');
// A provider error that quotes the key comes back with the key cut out.
// The handler's own realm's Error, as a provider SDK in main would throw.
const VmError = vm.runInContext('Error', context);
ai.generateText = async () => { throw new VmError(`401 Incorrect API key provided: ${FAKE_KEY}. You passed ${FAKE_KEY}.`); };
const failed = await handlers.get('ai:complete')(event, { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] });
assert.equal(failed.success, false);
assert.ok(!failed.error.includes(FAKE_KEY), 'the key text is redacted');
assert.equal(failed.error, '401 Incorrect API key provided: [key]. You passed [key].');
ai.generateText = async () => { throw `raw ${FAKE_KEY}`; };
assert.equal((await handlers.get('ai:complete')(event, { provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }] })).error, 'raw [key]', 'a thrown string too');
ai.generateText = async ({ model }) => ({ text: `answered by ${model.name}` });
assert.deepEqual(await call('ai:complete', { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }), { success: true, text: 'answered by gpt-test' },
  'the model comes from the connector settings');
assert.deepEqual(await call('ai:complete', { provider: 'google', messages: [{ role: 'user', content: 'hi' }] }),
  { success: false, error: 'Gemini is not set up. Set it up in Settings › Connectors.' });
delete settings.__secrets; delete settings.connectors;
keychain.codec = { available: true };

// P0-1: actual IPC bodies over the real disk and the shared safe-fs hook.
const raceScratch = realFs.mkdtempSync(path.join(tmpdir(), 'neuron-ipc-race-'));
let raceFailures = 0;
try {
  context.fs = realFs;
  context.openSafe = policy.openSafe;
  context.mkdirSafeSync = policy.mkdirSafeSync;
  context.unlinkSafeSync = policy.unlinkSafeSync;
  context.renameSafe = policy.renameSafe;
  context.writeAtomically = policy.writeAtomically;
  context.realpathInside = policy.realpathInside;
  for (const [channel, phase] of [
    ['notes:read', 'after-open'], ['notes:write', 'before-open'],
    ['notes:delete', 'before-path-check'], ['workspace:rename', 'before-path-check'],
    ['notes:write-links', 'before-open'],
  ]) {
    try {
    const ws = path.join(raceScratch, channel.replace(':', '-'));
    const parent = path.join(ws, 'folder');
    const outside = path.join(ws, '..', `${path.basename(ws)}-outside`);
    realFs.mkdirSync(parent, { recursive: true }); realFs.mkdirSync(outside);
    realFs.writeFileSync(path.join(parent, 'note.md'), 'inside');
    realFs.writeFileSync(path.join(outside, 'note.md'), 'outside secret');
    entry.repo = ws;
    let swapped = false;
    policy.setSafeFsTestHook((at, file) => {
      if (!swapped && at === phase && file.startsWith(parent + path.sep)) {
        const held = path.join(ws, 'held-open-file');
        const relocate = process.platform === 'win32' && phase === 'after-open';
        if (relocate) realFs.renameSync(file, held);
        realFs.renameSync(parent, `${parent}-original`);
        realFs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
        if (relocate) realFs.renameSync(held, path.join(`${parent}-original`, path.basename(file)));
        swapped = true;
      }
    });
    const args = channel === 'workspace:rename' ? ['folder/note.md', 'folder/renamed.md'] :
      channel === 'notes:write-links' ? [[{ path: 'folder/note.md', content: 'incoming' }]] : ['folder/note.md', 'incoming'];
    const result = await handlers.get(channel)(event, ...args);
    policy.setSafeFsTestHook();
    assert.ok(swapped, `${channel}: exercised the race`);
    if (channel === 'notes:read') assert.match(result, /^Error:/);
    else assert.equal(result.success, false, channel);
    assert.equal(realFs.readFileSync(path.join(outside, 'note.md'), 'utf8'), 'outside secret');
    assert.deepEqual(realFs.readdirSync(outside), ['note.md'], `${channel}: no outside writes`);
    assert.equal(realFs.readFileSync(path.join(`${parent}-original`, 'note.md'), 'utf8'), 'inside');
    console.log(`  ok  P0-1 ${channel} refuses a parent swap`);
    } catch (error) {
      raceFailures++;
      console.error(`  FAIL P0-1 ${channel}: ${error.message}`);
    } finally { policy.setSafeFsTestHook(); }
  }
} finally {
  policy.setSafeFsTestHook();
  realFs.rmSync(raceScratch, { recursive: true, force: true });
}
assert.equal(raceFailures, 0, 'every IPC race must be refused');

// R1: a save on its way never writes over a change made outside Neuron. The
// real handler over the real disk; the outside program writes while the save's
// temporary file is being created (the safe-fs hook), after the first check.
const r1 = realFs.mkdtempSync(path.join(tmpdir(), 'neuron-r1-'));
try {
  entry.repo = r1;
  const note = path.join(r1, 'note.md');
  const disk = () => realFs.readFileSync(note, 'utf8');
  const hash = policy.textHash;
  const write = (content, base) => handlers.get('notes:write')(event, 'note.md', content, base);
  realFs.writeFileSync(note, 'base');
  // Unchanged disk: written.
  assert.deepEqual(JSON.parse(JSON.stringify(await write('first', hash('base')))), { success: true });
  assert.equal(disk(), 'first');
  // Our own back-to-back saves, both based on the version before them: never a conflict.
  const results = await Promise.all([write('one', hash('first')), write('two', hash('first')), write('three', hash('first'))]);
  assert.deepEqual(results.map((r) => r.success), [true, true, true]);
  assert.equal(disk(), 'three');
  // Changed outside while the save is being written: refused, the file untouched, no temp left.
  let outside = false;
  policy.setSafeFsTestHook((at, file) => {
    if (!outside && at === 'before-open' && file.endsWith('.tmp')) { realFs.writeFileSync(note, 'theirs'); outside = true; }
  });
  const refused = await write('mine', hash('three'));
  policy.setSafeFsTestHook();
  assert.ok(outside, 'the outside write overlapped the save');
  assert.deepEqual(JSON.parse(JSON.stringify(refused)), { success: false, conflict: true, error: 'This file changed outside Neuron.' });
  assert.equal(disk(), 'theirs');
  assert.deepEqual(realFs.readdirSync(r1), ['note.md'], 'no temporary file left');
  // Changed outside while queued behind another save: refused too.
  realFs.writeFileSync(note, 'three');
  const [queuedFirst, queuedSecond] = await Promise.all([
    write('four', hash('three')).then((result) => { realFs.writeFileSync(note, 'theirs again'); return result; }),
    write('five', hash('three')),
  ]);
  assert.equal(queuedFirst.success, true);
  assert.equal(queuedSecond.conflict, true);
  assert.equal(disk(), 'theirs again');
  // Keep my version: sent again based on the file as it is now, and written.
  assert.equal((await write('mine', hash('theirs again'))).success, true);
  assert.equal(disk(), 'mine');
  // Another window's save is not this window's own: its text is an outside change here.
  const otherFrame2 = {};
  const otherSender2 = { id: 3, mainFrame: otherFrame2 };
  appWindows.set(3, { window: { webContents: otherSender2, isDestroyed: () => false }, repo: r1, kind: 'workspace' });
  assert.equal((await handlers.get('notes:write')({ sender: otherSender2, senderFrame: otherFrame2 }, 'note.md', 'other window', hash('mine'))).success, true);
  assert.equal((await write('stale', hash('mine'))).conflict, true);
  assert.equal(disk(), 'other window');
  appWindows.delete(3);
  // A file that is gone is written anew; no base, nothing compared.
  realFs.rmSync(note);
  assert.equal((await write('again', hash('mine'))).success, true);
  assert.equal((await write('unchecked')).success, true);
  assert.equal(disk(), 'unchecked');
  console.log('  ok  R1 a save on its way never writes over an outside change');
} finally {
  policy.setSafeFsTestHook();
  entry.repo = '/workspace';
  realFs.rmSync(r1, { recursive: true, force: true });
}

// Workspace conflict handlers: Settings window refused, non-conflict and traversal paths refused.
const conflictScratch = realFs.mkdtempSync(path.join(tmpdir(), 'neuron-conflicts-guard-'));
try {
  realFs.writeFileSync(path.join(conflictScratch, 'note.md'), 'original');
  realFs.writeFileSync(path.join(conflictScratch, 'note (conflict, dev, 2026-12-15 12345678).md'), 'copy');
  context.listWorkspaceConflicts = policy.listWorkspaceConflicts;
  entry.repo = conflictScratch;
  entry.kind = 'settings';
  for (const [ch, args] of [
    ['conflicts:list', []], ['conflicts:compare', ['note (conflict, dev, 2026-12-15 12345678).md']],
    ['conflicts:keep-copy', ['note (conflict, dev, 2026-12-15 12345678).md']], ['conflicts:keep-original', ['note (conflict, dev, 2026-12-15 12345678).md']],
  ]) {
    assert.equal((await handlers.get(ch)(event, ...args)).success, false, `${ch} refuses settings window`);
  }
  entry.kind = 'workspace';
  for (const badPath of ['note.md', '../secret.md', 42]) {
    for (const ch of ['conflicts:compare', 'conflicts:keep-copy', 'conflicts:keep-original']) {
      assert.equal((await handlers.get(ch)(event, badPath)).success, false, `${ch} refuses ${badPath}`);
    }
  }
  assert.equal((await handlers.get('conflicts:list')(event)).groups.length, 1);
} finally {
  context.listWorkspaceConflicts = async () => [];
  entry.repo = '/workspace';
  entry.kind = 'workspace';
  realFs.rmSync(conflictScratch, { recursive: true, force: true });
}

console.log(`main-guards: ${handlers.size} handlers, ${refused} sender refusals, ${badTypes} argument/path refusals; reveal, 25 MB limit, delete, 5 save scenarios, secrets and ai:complete passed`);

import { contextBridge, ipcRenderer } from 'electron';

interface RepositoryInfo { path: string; name: string; cloud: boolean }
interface AiMessage { role: 'user' | 'assistant'; content: string }
/** Where an S3 store is; main checks every field. Nothing secret. */
interface S3Target { kind: 's3'; endpoint: string; region: string; bucket: string; prefix?: string; spkiPin?: string }
interface OAuthTarget { kind: 'graph' | 'dropbox' | 'drive'; clientId: string }
interface NeuronTarget { kind: 'neuron'; endpoint: string; spkiPin?: string }
type StoreTarget = S3Target | OAuthTarget | NeuronTarget;
let fileBase: string | undefined;

contextBridge.exposeInMainWorld('electronAPI', {
  // The renderer used to sniff this from `navigator.platform`, which is
  // deprecated and describes the browser engine rather than the host. This is
  // the value main actually runs on. A plain string, not the `process` object:
  // exposing that across the bridge would hand the renderer far more than the
  // one fact it needs.
  platform: process.platform,
  exportBoardPdf: (name: string, pages: string[]) => ipcRenderer.invoke('board:export-pdf', name, pages),
  importBoardImage: (png: string) => ipcRenderer.invoke('board:import-image', png),
  boardImageData: (path: string) => ipcRenderer.invoke('board:image-data', path),
  // Notes
  listNotes: () => ipcRenderer.invoke('notes:list'),
  listEntries: () => ipcRenderer.invoke('workspace:entries'),
  revealInFolder: (relativePath: string) => ipcRenderer.invoke('workspace:reveal', relativePath),
  // A neuron-file:// URL for a workspace image, video or audio file, carrying
  // this window's token. Asked for once; '' when this window has no workspace.
  fileUrl: (relativePath: string) => {
    fileBase ??= ipcRenderer.sendSync('workspace:file-base') ?? undefined;
    return fileBase ? fileBase + encodeURIComponent(relativePath) : '';
  },
  onWorkspaceChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('workspace:changed', listener);
    return () => ipcRenderer.removeListener('workspace:changed', listener);
  },
  // The watcher stopped because the system ran out of watches or file handles.
  onWatchLimit: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('workspace:watch-limit', listener);
    return () => ipcRenderer.removeListener('workspace:watch-limit', listener);
  },
  readNote: (relativePath: string) => ipcRenderer.invoke('notes:read', relativePath),
  // base: contentHash of the version the edit was based on (see notes:write).
  writeNote: (relativePath: string, content: string, base?: string) => ipcRenderer.invoke('notes:write', relativePath, content, base),
  deleteNote: (relativePath: string) => ipcRenderer.invoke('notes:delete', relativePath),
  createSection: (relativePath: string) => ipcRenderer.invoke('notes:create-section', relativePath),
  renamePath: (from: string, to: string) => ipcRenderer.invoke('workspace:rename', from, to),
  writeLinks: (edits: { path: string; content: string }[]) => ipcRenderer.invoke('notes:write-links', edits),
  journal: {
    list: (relativePath?: string) => ipcRenderer.invoke('journal:list', relativePath),
    restore: (entryId: string) => ipcRenderer.invoke('journal:restore', entryId),
  },
  getNotesDirectory: () => ipcRenderer.invoke('notes:get-dir'),
  logError: (errorData: { phase: string; error_message: string; stack_trace: string; remediation_step: string }) =>
    ipcRenderer.invoke('notes:log-error', errorData),
  diagnostics: {
    openLogs: () => ipcRenderer.invoke('diagnostics:open-logs'),
  },
  onNotesChanged: (callback: (event: 'add' | 'change' | 'unlink', path: string) => void) => {
    const listener = (_event: unknown, type: 'add' | 'change' | 'unlink', path: string) => callback(type, path);
    ipcRenderer.on('notes:changed', listener);
    return () => ipcRenderer.removeListener('notes:changed', listener);
  },

  // Publish credentials only travel to main; they are never read back.
  publish: {
    targets: () => ipcRenderer.invoke('publish:targets'),
    saveTarget: (target: unknown) => ipcRenderer.invoke('publish:target-save', target),
    deleteTarget: (kind: string) => ipcRenderer.invoke('publish:target-delete', kind),
    saveToken: (kind: string, token: string, target?: unknown) => ipcRenderer.invoke('publish:token-save', kind, token, target),
    clearToken: (kind: string) => ipcRenderer.invoke('publish:token-clear', kind),
    test: (kind: string) => ipcRenderer.invoke('publish:test-connection', kind),
    preview: (dir: string, kind: string, noindex: boolean) => ipcRenderer.invoke('publish:preview', dir, kind, noindex),
    publish: (dir: string, kind: string, hash: string) => ipcRenderer.invoke('publish:publish', dir, kind, hash),
    unpublish: (dir: string | null, kind: string, ref: string, credential?: string) => ipcRenderer.invoke('publish:unpublish', dir === null ? 'all-deployments' : dir, kind, ref, credential),
    deployments: (dir: string | null) => ipcRenderer.invoke('publish:deployments', dir === null ? 'all-deployments' : dir),
    takeSelection: () => ipcRenderer.invoke('publish:selection'),
    // Workspace windows: name the notes "Publish…" marked, for Settings to highlight.
    select: (paths: string[]) => ipcRenderer.invoke('workspace:publish-select', paths),
  },

  // Sync (setup is restricted to Settings; workspace actions use the sender's workspace)
  sync: {
    connectPlainCloud: (dir: string, target: import('../shared/plain-cloud').PlainCloudForm) => ipcRenderer.invoke('plain-cloud:connect', dir, target),
    webDavFingerprint: (dir: string, target: { url: string }) => ipcRenderer.invoke('webdav:fingerprint', dir, target),
    webDavSetup: (dir: string, target: { url: string; spkiPin?: string }, credentials: { username: string; password: string }) => ipcRenderer.invoke('webdav:setup', dir, target, credentials),
    webDavNow: () => ipcRenderer.invoke('webdav:now'),
    onWebDavStatus: (callback: (status: import('../shared/sync-status').SyncStatus) => void) => {
      const listener = (_event: unknown, status: import('../shared/sync-status').SyncStatus) => callback(status);
      ipcRenderer.on('webdav:status', listener);
      return () => ipcRenderer.removeListener('webdav:status', listener);
    },
    available: () => ipcRenderer.invoke('sync:available'),
    status: () => ipcRenderer.invoke('sync:status'),
    conflictsList: () => ipcRenderer.invoke('conflicts:list'),
    conflictsCompare: (copy: string) => ipcRenderer.invoke('conflicts:compare', copy),
    conflictsKeepCopy: (copy: string) => ipcRenderer.invoke('conflicts:keep-copy', copy),
    conflictsKeepOriginal: (copy: string) => ipcRenderer.invoke('conflicts:keep-original', copy),
    list: () => ipcRenderer.invoke('sync:list'),
    providerList: () => ipcRenderer.invoke('sync:provider-list'),
    providerCompare: (dir: string, copy: string) => ipcRenderer.invoke('sync:provider-compare', dir, copy),
    providerResolve: (dir: string, copy: string, original: string, choice: 'mine' | 'theirs' | 'both', mineHash: string, theirsHash: string) => ipcRenderer.invoke('sync:provider-resolve', dir, copy, original, choice, mineHash, theirsHash),
    setup: (dir: string, store?: StoreTarget) => ipcRenderer.invoke('sync:setup', dir, store),
    confirm: (dir: string, typed: string) => ipcRenderer.invoke('sync:confirm', dir, typed),
    cancel: (dir: string) => ipcRenderer.invoke('sync:cancel', dir),
    join: (dir: string, recoveryKey: string, store?: StoreTarget) => ipcRenderer.invoke('sync:join', dir, recoveryKey, store),
    now: (dir: string) => ipcRenderer.invoke('sync:now', dir),
    approve: (dir: string, token: string) => ipcRenderer.invoke('sync:approve', dir, token),
    clearAlarm: (dir: string) => ipcRenderer.invoke('sync:clear-alarm', dir),
    disable: (dir: string) => ipcRenderer.invoke('sync:disable', dir),
    pairNew: (dir: string, action: 'start' | 'poll' | 'confirm' | 'cancel', store?: StoreTarget) => ipcRenderer.invoke('sync:pair-new', dir, action, store),
    // The S3 key goes one way: main keeps it, nothing reads it back.
    s3SaveKey: (dir: string, credentials: { accessKeyId: string; secretAccessKey: string }) => ipcRenderer.invoke('sync:s3-save-key', dir, credentials),
    s3ClearKey: (dir: string) => ipcRenderer.invoke('sync:s3-clear-key', dir),
    s3Test: (dir: string, s3: S3Target) => ipcRenderer.invoke('sync:s3-test', dir, s3),
    // OneDrive/Dropbox tokens and a Neuron Server's enrolment token go one way too.
    oauthSignIn: (dir: string, oauth: OAuthTarget) => ipcRenderer.invoke('sync:oauth-sign-in', dir, oauth),
    oauthSignOut: (dir: string) => ipcRenderer.invoke('sync:oauth-sign-out', dir),
    neuronEnroll: (dir: string, server: NeuronTarget, token: string) => ipcRenderer.invoke('sync:neuron-enroll', dir, server, token),
    storeTest: (dir: string, store: OAuthTarget | NeuronTarget) => ipcRenderer.invoke('sync:store-test', dir, store),
    devices: (dir: string) => ipcRenderer.invoke('sync:devices', dir),
    removeDevice: (dir: string, deviceId: string, recoveryKey: string) => ipcRenderer.invoke('sync:remove-device', dir, deviceId, recoveryKey),
    pairAdd: (dir: string, action: 'list' | 'accept' | 'poll' | 'approve' | 'cancel', sid?: string) => ipcRenderer.invoke('sync:pair-add', dir, action, sid),
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('sync:changed', listener);
      return () => ipcRenderer.removeListener('sync:changed', listener);
    },
  },

  // Repository
  repository: {
    getCurrent: () => ipcRenderer.invoke('repository:get-current'),
    activity: () => ipcRenderer.invoke('repository:activity'),
    setActivity: (enabled: boolean) => ipcRenderer.invoke('repository:set-activity', enabled),
    writable: (relativeFile?: string) => ipcRenderer.invoke('repository:writable', relativeFile),
    listRecent: () => ipcRenderer.invoke('repository:list-recent'),
    create: () => ipcRenderer.invoke('repository:create'),
    open: () => ipcRenderer.invoke('repository:open'),
    switch: (dir: string) => ipcRenderer.invoke('repository:switch', dir),
    setName: (dir: string, name: string) => ipcRenderer.invoke('repository:set-name', dir, name),
    remove: (dir: string) => ipcRenderer.invoke('repository:remove', dir),
    reveal: (dir: string) => ipcRenderer.invoke('repository:reveal', dir),
    onChanged: (callback: (repo: RepositoryInfo | null) => void) => {
      const listener = (_event: unknown, repo: RepositoryInfo | null) => callback(repo);
      ipcRenderer.on('repository:changed', listener);
      return () => ipcRenderer.removeListener('repository:changed', listener);
    },
  },

  // Workspace templates — a template is a folder under `examples`, copied into
  // wherever the user chooses.
  templates: {
    list: () => ipcRenderer.invoke('templates:list'),
    create: (templateId: string) => ipcRenderer.invoke('templates:create', templateId),
  },

  // Window controls
  windowControls: {
    setOverlayColors: (colors: { color: string; symbolColor: string }) => ipcRenderer.invoke('window:set-overlay-colors', colors),
    // Settings is about the app, not one workspace, so it opens in its own window at a section.
    openPage: (section: string) => ipcRenderer.invoke('window:open-page', section),
    onShowSection: (callback: (section: string) => void) => {
      const listener = (_event: unknown, section: string) => callback(section);
      ipcRenderer.on('settings:show-section', listener);
      return () => ipcRenderer.removeListener('settings:show-section', listener);
    },
    // The workspace of the window that opened Settings, while it is still open.
    openerWorkspace: () => ipcRenderer.invoke('window:opener-workspace'),
    // Menu items the macOS application menu owns but the renderer performs.
    onMenuCommand: (callback: (command: string) => void) => {
      const listener = (_event: unknown, command: string) => callback(command);
      ipcRenderer.on('menu:command', listener);
      return () => ipcRenderer.removeListener('menu:command', listener);
    },
    chromeState: () => ipcRenderer.invoke('window:chrome-state'),
    toggleFullScreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
    onChromeStateChanged: (callback: (state: { fullScreen: boolean }) => void) => {
      const listener = (_event: unknown, state: { fullScreen: boolean }) => callback(state);
      ipcRenderer.on('window:chrome-state-changed', listener);
      return () => ipcRenderer.removeListener('window:chrome-state-changed', listener);
    },
  },

  // Settings (generic key/value for plugin config + state)
  settings: {
    get: (key: string) => ipcRenderer.invoke('settings:get', key),
    set: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
    // Another window changed a setting. Only the key arrives; read the value with get().
    onChanged: (callback: (key: string) => void) => {
      const listener = (_event: unknown, key: string) => callback(key);
      ipcRenderer.on('settings:changed', listener);
      return () => { ipcRenderer.removeListener('settings:changed', listener); };
    },
    // Write-only by design: a secret can be stored and its presence checked,
    // never read back into the renderer.
    setSecret: (scope: string, field: string, value: string) => ipcRenderer.invoke('settings:set-secret', scope, field, value),
    hasSecret: (scope: string, field: string) => ipcRenderer.invoke('settings:has-secret', scope, field),
  },

  // Privileged plugin capabilities
  ai: {
    complete: (request: { provider: string; model?: string; system?: string; messages: AiMessage[] }) =>
      ipcRenderer.invoke('ai:complete', request),
  },
  net: {
    request: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) =>
      ipcRenderer.invoke('plugin:net-request', req),
  },
  terminal: {
    // `key` names the terminal, not the shell: reattaching with the same key
    // returns the same shell and its scrollback, and a new key is a new
    // terminal with its own.
    spawn: (opts: { cols?: number; rows?: number; key?: string }) => ipcRenderer.invoke('terminal:spawn', opts),
    history: (id: number) => ipcRenderer.invoke('terminal:history', id),
    write: (id: number, data: string) => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id: number, cols: number, rows: number) => ipcRenderer.invoke('terminal:resize', id, cols, rows),
    windowsPty: () => ipcRenderer.invoke('terminal:windows-pty'),
    kill: (id: number) => ipcRenderer.invoke('terminal:kill', id),
    onData: (callback: (id: number, data: string) => void) => {
      const listener = (_event: unknown, id: number, data: string) => callback(id, data);
      ipcRenderer.on('terminal:data', listener);
      return () => ipcRenderer.removeListener('terminal:data', listener);
    },
    onExit: (callback: (id: number, exitCode: number) => void) => {
      const listener = (_event: unknown, id: number, exitCode: number) => callback(id, exitCode);
      ipcRenderer.on('terminal:exit', listener);
      return () => ipcRenderer.removeListener('terminal:exit', listener);
    },
  },
  htmxViews: {
    open: (relativePath: string, theme?: 'light' | 'dark') => ipcRenderer.invoke('htmx-views:open', relativePath, theme),
    approve: (relativePath: string, contentHash: string) => ipcRenderer.invoke('htmx-views:approve', relativePath, contentHash),
    close: (sessionId: string) => ipcRenderer.invoke('htmx-views:close', sessionId),
    resetApproval: (relativePath: string) => ipcRenderer.invoke('htmx-views:reset-approval', relativePath),
    listTrusted: () => ipcRenderer.invoke('htmx-views:list-trusted'),
    onTrustChanged: (callback: (relativePath: string) => void) => {
      const listener = (_event: unknown, relativePath: string) => callback(relativePath);
      ipcRenderer.on('htmx-views:trust-changed', listener);
      return () => ipcRenderer.removeListener('htmx-views:trust-changed', listener);
    },
  },
  cookies: {
    importChrome: (domain: string) => ipcRenderer.invoke('cookies:import-chrome', domain),
  },
});

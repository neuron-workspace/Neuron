import { app, BrowserWindow, dialog, shell, crashReporter, protocol } from 'electron';
import { decideOpen, type SettingsSection, type WindowKind } from '../shared/workspace-windows';
import { autoUpdater } from 'electron-updater';
import { cleanupChromeCookieCopies } from './chrome-cookies';
import { initHtmxViews, getViewServerOrigin, revokeAllViewSessions } from './htmx';
import { DEV_URL, isAppContent, isSameOrigin } from './navigation';
import { folderKey } from './recentRepos';
import { configureWriteJournal } from './journal';
import { installApplicationMenu } from './menu';
import { configureUpdater } from './updater';
import { errorDetails } from './diagnostic-logger';
import { configureCrashReporter } from './crash-reporter';
import { workspacePathFromArgv } from './workspace-argv';
import * as path from 'path';
import * as fs from 'fs';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { isListedFile, isUnlistedText } from '../shared/file-kinds';
import { FILE_SCHEME, respondWithFile } from './file-protocol';
import { isWatchLimitError, watchWorkspace } from './workspace-watcher';
// IPC handlers live in ./ipc, one module per channel group; this file boots the
// app, makes windows and points them at workspaces.
import {
  appWindows, entryOf, repoOf, focusWindow, diagnostics, readSettings, writeSettings, isInstallWorkspace, usableRepo, savedRepo, repoInfo, type AppWindow,
} from './ipc/context';
import { registerWindowIpc, clearSettingsOpener, openSettingsOpener } from './ipc/window';
import { registerSettingsIpc, migrateConnectorSecrets } from './ipc/settings';
import { registerTerminalIpc, disposeWindowPtys, killAllPtys } from './ipc/terminal';
import { registerAiIpc } from './ipc/ai';
import { registerBoardExportIpc } from './ipc/board-export';
import { registerPublishIpc } from './ipc/publish';
import { registerNotesIpc } from './ipc/notes';
import { registerWorkspaceIpc, ensureDefaultRepo, rememberRepo } from './ipc/workspace';
import { registerSyncIpc, reconcileSync, setWriteJournal, syncHosts, webDavHosts, stopWebDav } from './ipc/sync';


const RENDERER_ROOT = pathToFileURL(path.join(__dirname, '../renderer') + path.sep).href;
/**
 * Unpackaged build: the renderer comes from the dev server. The one switch for
 * loading DEV_URL and for letting the app frame navigate to it, so a packaged
 * app never trusts that port, whatever NODE_ENV says.
 */
const IS_DEV = !app.isPackaged;
const timingStart = IS_DEV && process.env.NEURON_TIMING === '1' ? performance.now() : null;
const timing = (step: string) => { if (timingStart !== null) console.log(`[timing] ${step}: ${(performance.now() - timingStart).toFixed(0)} ms`); };

// Before `ready`, as Electron requires. Streamed so <video> can seek; no fetch
// and no CORS, so page script cannot read these files through it.
protocol.registerSchemesAsPrivileged([{
  scheme: FILE_SCHEME,
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: false, corsEnabled: false },
}]);
/** The workspace window used last, for things with no sender (a second launch). */
let lastWorkspaceId: number | null = null;
let handlingFatalError = false;

// Before anything else, including the handlers below: they cannot catch a crash
// beneath JavaScript (a Chromium CHECK() ends the process with
// EXCEPTION_BREAKPOINT), but out-of-process Crashpad records it. Started here
// rather than in `ready` because Crashpad only sees what happens after it
// starts and startup crashes matter most. Nothing is uploaded; see ./crash-reporter.
const crashDumps = configureCrashReporter(app, crashReporter, app.getPath('logs'));

process.on('uncaughtException', async (error) => {
  if (handlingFatalError) return;
  handlingFatalError = true;
  const details = errorDetails(error);
  await diagnostics.write({ level: 'error', category: 'main.uncaught-exception', ...details });
  // Main-process state is unknown after an uncaught exception. Continuing could
  // corrupt an open workspace, so record it first, explain where the log is,
  // then terminate instead of silently swallowing the failure.
  dialog.showErrorBox(
    'Neuron encountered a fatal error',
    `Neuron must close to protect your workspace. Diagnostic details were saved locally in:\n\n${diagnostics.filePath}`,
  );
  app.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const details = errorDetails(reason);
  void diagnostics.write({ level: 'error', category: 'main.unhandled-rejection', ...details });
});

app.on('render-process-gone', (_event, contents, details) => {
  void diagnostics.write({
    level: 'error',
    category: 'renderer.gone',
    message: `reason=${details.reason}; exitCode=${details.exitCode}; url=${contents.getURL()}`,
  });
});

app.on('child-process-gone', (_event, details) => {
  void diagnostics.write({
    level: 'error',
    category: 'child-process.gone',
    message: `type=${details.type}; reason=${details.reason}; exitCode=${details.exitCode}; name=${details.name ?? 'unknown'}`,
  });
});

/** Point one window at a workspace (or at none). */
function bindRepo(entry: AppWindow, dir: string | null): void {
  revokeAllViewSessions(); // HTMX view tokens are workspace-bound
  // A shell's working directory is fixed when it starts, so this window's
  // shells belong to the workspace it is leaving. Ending them lets the panel
  // start new ones rooted in the workspace it now shows.
  disposeWindowPtys(entry.window.webContents.id);
  entry.repo = dir;
  setupWatcher(entry);
  reconcileSync();
  if (!entry.window.isDestroyed()) entry.window.webContents.send('repository:changed', dir ? repoInfo(dir) : null);
}

/**
 * Open a workspace without disturbing one that is already open.
 *
 * Already on screen: that window comes forward. Asked for by an empty first-run
 * window: it takes the folder. Otherwise the folder gets a window of its own.
 */
function openWorkspace(dir: string, from: AppWindow | null): boolean {
  if (!usableRepo(dir)) return false;
  rememberRepo(dir);
  const decision = decideOpen(
    dir,
    [...appWindows.entries()].map(([id, entry]) => ({ id, kind: entry.kind, repo: entry.repo })),
    from ? from.window.webContents.id : null,
    folderKey,
  );
  if (decision.action === 'new') { createWindow('workspace', dir); return true; }
  const target = appWindows.get(decision.id);
  if (!target) return false;
  if (decision.action === 'adopt') bindRepo(target, dir);
  focusWindow(target.window);
  return true;
}

// ==========================================================================
// File watcher — re-initializes against the active repository.
// ==========================================================================

function setupWatcher(entry: AppWindow) {
  if (entry.watcher) {
    entry.watcher.close();
    entry.watcher = null;
  }
  const dir = entry.repo;
  if (!dir) return;

  entry.watcher = watchWorkspace(dir, (event, relativePath) => {
    syncHosts.get(folderKey(dir))?.host.touch();
    webDavHosts.get(folderKey(dir))?.host.touch();
    if (entry.window.isDestroyed()) return;
    // Text files too (JSON, YAML, a README): an open one follows its file on
    // disk the way a note does. The renderer keeps them out of its notes.
    if (isListedFile(relativePath) || isUnlistedText(relativePath) || event === 'unlink') {
      entry.window.webContents.send('notes:changed', event, relativePath);
    }
    // The renderer asks for the full listing again. Not for edits to notes, or
    // every save while typing would re-walk the folder. Other files count even
    // on 'change': the native watcher can report a new file as one.
    if (event !== 'change' || !isListedFile(relativePath)) entry.window.webContents.send('workspace:changed');
  }, {
    // Linux runs out of inotify watches in a large workspace (ENOSPC), and any
    // system can run out of file handles (EMFILE). Neuron goes on without the
    // watcher; the window says so once for this workspace.
    onError: (error) => {
      if (!isWatchLimitError(error) || entry.window.isDestroyed() || entry.watchLimitNoticed === dir) return;
      entry.watchLimitNoticed = dir;
      entry.window.webContents.send('workspace:watch-limit');
    },
  });
}

// ==========================================================================
// Window
// ==========================================================================

function createWindow(kind: WindowKind = 'workspace', repo: string | null = savedRepo(), section?: SettingsSection): AppWindow {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(process.cwd(), 'build', 'icon.png');
  // Set only by e2e/fixtures.ts: a test run opens a hundred windows, and each one
  // used to land on top of whatever the developer was doing and take the
  // keyboard. In this mode the window is placed off-screen and shown without
  // focus. It must still render and run timers at full speed while nobody can
  // see it, or tests that wait on a frame would stall.
  const testInBackground = !app.isPackaged && process.env.NEURON_E2E_BACKGROUND === '1';

  const window = new BrowserWindow({
    width: 1320,
    height: 860,
    ...(testInBackground ? { x: -32000, y: -32000, show: false } : {}),
    minWidth: 720,
    minHeight: 560,
    title: 'Neuron',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    // Windows and Linux: the OS draws the frame and the window buttons
    // (Window Controls Overlay) beside Neuron's 40px toolbar. A frameless window
    // overhung the screen when maximised and needed a padding hack, which then
    // left a strip across the top in full screen. 39px leaves the toolbar's
    // bottom border visible under the buttons. macOS keeps its traffic lights.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 13 } }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: { height: 39, color: '#f3f4f6', symbolColor: '#171a1f' } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Electron's defaults, stated so a later change cannot drop them unseen.
      // The preload needs nothing but `electron` (contextBridge, ipcRenderer),
      // which is what a sandboxed preload is allowed.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // enables in-app browser tabs (<webview>)
      ...(testInBackground ? { backgroundThrottling: false } : {}),
    },
    backgroundColor: '#f3f4f6',
  });
  if (timingStart !== null) window.once('ready-to-show', () => timing(`${kind} window ready`));
  if (testInBackground) window.once('ready-to-show', () => { if (!window.isDestroyed()) window.showInactive(); });
  // Settings is a smaller window with no workspace of its own.
  if (kind !== 'workspace') { window.setMinimumSize(760, 520); window.setSize(1000, 720); }
  const entry: AppWindow = { window, kind, repo: kind === 'workspace' ? usableRepo(repo) : null, watcher: null, watchLimitNoticed: null, fileToken: randomBytes(32).toString('hex') };
  const id = window.webContents.id;
  appWindows.set(id, entry);
  if (kind === 'workspace') lastWorkspaceId = id;

  // Windows and Linux hide Electron's default menu bar entirely; the in-app
  // title bar is the menu there. On macOS the menu bar is not part of the
  // window at all, so hiding it would be meaningless and the real application
  // menu is installed instead.
  if (process.platform !== 'darwin') window.setMenuBarVisibility(false);
  installApplicationMenu(() => BrowserWindow.getFocusedWindow());

  const query: Record<string, string> | null = kind === 'workspace' ? null : { window: kind, ...(section ? { section } : {}) };
  if (IS_DEV) {
    void window.loadURL(query ? DEV_URL + (DEV_URL.includes('?') ? '&' : '?') + new URLSearchParams(query).toString() : DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'), query ? { query } : undefined);
  }

  // Full screen hides the toolbar; editors also use these events to remeasure.
  // The event says which way it went. On Windows isFullScreen() still reports
  // the old state while enter-full-screen fires, so asking would hide nothing.
  const emitChromeState = (fullScreen: boolean) => {
    if (!window.isDestroyed()) window.webContents.send('window:chrome-state-changed', { fullScreen });
  };
  window.on('enter-full-screen', () => emitChromeState(true));
  window.on('leave-full-screen', () => emitChromeState(false));
  // The workspace used last is the one the next launch reopens.
  window.on('focus', () => {
    if (entry.kind !== 'workspace') return;
    lastWorkspaceId = id;
    if (entry.repo && readSettings().repositories.current !== entry.repo) {
      const settings = readSettings();
      settings.repositories.current = entry.repo;
      writeSettings(settings);
    }
  });

  window.on('closed', () => {
    disposeWindowPtys(id);
    entry.watcher?.close();
    entry.watcher = null;
    appWindows.delete(id);
    reconcileSync();
    if (lastWorkspaceId === id) lastWorkspaceId = null;
    if (kind === 'settings') clearSettingsOpener();
  });
  // ...and again on the way out, because 'closed' is not on every exit path.
  // A shell that outlives the app is not a test problem: it is a process the
  // user never sees and cannot stop.
  app.once('before-quit', killAllPtys);

  setupWatcher(entry);
  reconcileSync();
  return entry;
}

// ==========================================================================
// IPC — every channel, registered before `ready` (see ./ipc).
// ==========================================================================

registerSyncIpc();
registerPublishIpc();
registerWindowIpc({ createWindow });
registerSettingsIpc();
registerWorkspaceIpc({ openWorkspace, bindRepo });
registerNotesIpc(); registerTerminalIpc();
registerAiIpc(); registerBoardExportIpc();

/**
 * neuron-file:// -- workspace images, video and audio (canvas image cards
 * included) for the window that owns the token in the URL. See
 * respondWithFile in ./file-protocol.
 */
function serveWorkspaceFile(request: Request): Promise<Response> {
  return respondWithFile(request, (id) => {
    const entry = appWindows.get(id);
    return entry && !entry.window.isDestroyed() ? { token: entry.fileToken, repo: entry.repo } : null;
  });
}

// ==========================================================================
// Security — harden every web-contents, especially the in-app browser
// <webview>. The main process is the authoritative gate: renderer-set webview
// options can't weaken these.
// ==========================================================================

app.on('web-contents-created', (_event, contents) => {
  contents.on('preload-error', (_preloadEvent, preloadPath, error) => {
    void diagnostics.write({
      level: 'error',
      category: 'renderer.preload-error',
      message: `Preload failed: ${preloadPath}; ${error.message}`,
      stack: error.stack,
    });
  });
  contents.on('unresponsive', () => {
    void diagnostics.write({
      level: 'warn',
      category: 'renderer.unresponsive',
      message: `Renderer became unresponsive; url=${contents.getURL()}`,
    });
  });

  // 1. Force-safe options on any <webview> before it attaches: no preload, no
  //    Node, context isolation + sandbox on. (Electron security checklist #17.)
  contents.on('will-attach-webview', (_e, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });

  // Is this webContents an HTMX view (served from the loopback view server)?
  const isHtmxView = () => {
    const origin = getViewServerOrigin();
    return isSameOrigin(contents.getURL(), origin);
  };

  // 2. Never let a page spawn a new Electron window. HTMX views may not open
  //    anything at all (popups are an exfiltration channel for untrusted
  //    content); other pages hand http(s) popups to the OS browser.
  contents.setWindowOpenHandler(({ url }) => {
    if (!isHtmxView() && /^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 3. The app's own frame may not be navigated away from its bundled content
  //    (clickjacking / drive-by nav). An HTMX view webview is pinned to its own
  //    session on the view server. The browser <webview> may roam.
  const guardNavigation = (event: Electron.Event, url: string) => {
    if (isHtmxView()) {
      const origin = getViewServerOrigin();
      if (!isSameOrigin(url, origin)) event.preventDefault();
      return;
    }
    if (contents.getType() === 'webview') return;
    const allowed = isAppContent(url, RENDERER_ROOT, process.platform === 'win32', IS_DEV);
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  };
  contents.on('will-navigate', guardNavigation);
  contents.on('will-redirect', guardNavigation);

  // 4. Deny all permission requests (camera, mic, geolocation, …) from the
  //    embedded browser; scoped to the webview session so the app is untouched.
  if (contents.getType() === 'webview') {
    contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  }
});

// Single instance: launching Neuron again must focus the existing window,
// not spawn a rival process. Two instances share the same user-data
// directory, which corrupts caches ("Unable to move the cache: Access is
// denied") and makes the second launch look like the app failed to start.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', (_event, commandLine) => {
  const workspace = workspacePathFromArgv(commandLine, app.isPackaged, isInstallWorkspace);
  // A second launch with a folder opens it (in its own window unless it is
  // already on screen); without one it brings the app forward.
  if (workspace && openWorkspace(workspace, null)) return;
  const last = (lastWorkspaceId !== null ? appWindows.get(lastWorkspaceId) : undefined) ?? [...appWindows.values()][0];
  if (last) focusWindow(last.window);
});

initHtmxViews({
  getRepoRoot: repoOf, getSettingsRepoRoot: (event) => repoOf(event) ?? (entryOf(event)?.kind === 'settings' ? openSettingsOpener() : null),
  getSetting: (key) => { const settings = readSettings(); return key in settings ? settings[key] : null; },
  setSetting: (key, value) => { const settings = readSettings(); settings[key] = value; writeSettings(settings); },
  onApprovalReset: (root, rel, senderId) => {
    for (const [id, entry] of appWindows) if (id !== senderId && entry.kind === 'workspace' && entry.repo === root && !entry.window.isDestroyed()) entry.window.webContents.send('htmx-views:trust-changed', rel);
  },
});

/**
 * Whether this build carries a real code signature. Only macOS is asked:
 * Squirrel.Mac refuses to install into an app it cannot validate, and an
 * ad-hoc signature (these builds) does not validate. `CodeResources` exists for
 * any signed bundle; a missing provisioning profile does not decide this.
 */
function hasCodeSignature(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    // Contents/MacOS/<exe> -> Contents
    const contents = path.dirname(path.dirname(app.getPath('exe')));
    return fs.existsSync(path.join(contents, '_CodeSignature', 'CodeResources'))
      && fs.existsSync(path.join(contents, 'embedded.provisionprofile'));
  } catch {
    return false;
  }
}

app.on('ready', () => {
  timing('app ready'); cleanupChromeCookieCopies();
  void diagnostics.startSession({
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
  });
  // Recorded so the log says where the dumps are. A native crash writes a dump
  // and nothing else -- if the two are not findable together, whoever reads the
  // log later has no reason to think a dump exists at all.
  void diagnostics.write({
    level: 'info',
    category: 'app.crash-dumps',
    message: `Native crash dumps (local only, never uploaded): ${crashDumps}`,
  });
  setWriteJournal(configureWriteJournal(app.getPath('userData')));
  app.once('before-quit', () => { for (const { host } of syncHosts.values()) host.stop(); syncHosts.clear(); stopWebDav(); });
  migrateConnectorSecrets();
  ensureDefaultRepo();
  const workspace = workspacePathFromArgv(process.argv, app.isPackaged, isInstallWorkspace);
  if (workspace && usableRepo(workspace)) rememberRepo(workspace);
  protocol.handle(FILE_SCHEME, serveWorkspaceFile);
  timing('startup preparation complete'); createWindow();
  timing('window created');
  // GitHub-backed in-app updates. What counts as an update, and whether to look
  // at all, lives in ./updater so the rules are testable without Electron --
  // every branch there is a case where getting it wrong either offers an update
  // that cannot install or silently offers none.
  if (app.getName() === 'neuron') {
    const decision = configureUpdater(autoUpdater, {
      platform: process.platform,
      packaged: app.isPackaged,
      windowsStore: !!(process as NodeJS.Process & { windowsStore?: boolean }).windowsStore,
      version: app.getVersion(),
      signed: hasCodeSignature(),
    });
    if (decision.check) {
      autoUpdater.checkForUpdatesAndNotify().catch((err) => console.error('Update check failed:', err));
    }
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (appWindows.size === 0) createWindow();
});

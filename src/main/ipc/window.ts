// IPC — window controls, the Settings window, and the in-app browser's helpers.
import { ipcMain, session, shell } from 'electron';
import type { BrowserWindow } from 'electron';
import { settingsSectionOf, type SettingsSection, type WindowKind } from '../../shared/workspace-windows';
import { folderKey } from '../recentRepos';
import { importChromeCookies } from '../chrome-cookies';
import { appWindows, entryOf, windowOf, focusWindow, diagnostics, isRecord, repoInfo, type AppWindow } from './context';

/** The workspace of the window that last opened Settings, which its Workspaces section marks. */
let settingsOpener: string | null = null;

/** The Settings window closed: it no longer describes any workspace. */
export function clearSettingsOpener(): void {
  settingsOpener = null;
}

/** The workspace whose window opened Settings, while a window still shows it (in any spelling). */
export function openSettingsOpener(): string | null {
  const opener = settingsOpener;
  if (!opener) return null;
  const key = folderKey(opener);
  const open = [...appWindows.values()].some((entry) => entry.kind === 'workspace' && !!entry.repo && folderKey(entry.repo) === key);
  return open ? opener : null;
}

/** What the renderer needs to know to draw its chrome correctly. */
function chromeState(window: BrowserWindow) {
  return { fullScreen: window.isFullScreen() };
}

export function registerWindowIpc({ createWindow }: {
  createWindow: (kind?: WindowKind, repo?: string | null, section?: SettingsSection) => AppWindow;
}): void {
  ipcMain.handle('window:chrome-state', (event) => {
    const window = windowOf(event);
    return window ? chromeState(window) : { fullScreen: false };
  });
  // Windows and Linux have no application menu, so its togglefullscreen role does
  // not exist there; F11 and the palette reach full screen through this.
  ipcMain.handle('window:toggle-fullscreen', (event) => {
    const window = windowOf(event);
    window?.setFullScreen(!window.isFullScreen());
  });
  // Settings, Plugins and Workspaces are about the app, not one workspace, so
  // they are sections of one Settings window, brought forward if already open.
  ipcMain.handle('window:open-page', (event, asked: unknown) => {
    const from = entryOf(event);
    const section = settingsSectionOf(asked);
    if (!from || !section) return { success: false };
    // Asked from Settings itself, the workspace it describes stays the same.
    if (from.kind === 'workspace') settingsOpener = from.repo;
    const open = [...appWindows.values()].find((entry) => entry.kind === 'settings');
    if (open && !open.window.isDestroyed()) open.window.webContents.send('settings:show-section', section);
    focusWindow((open ?? createWindow('settings', null, section)).window);
    return { success: true };
  });
  // Only the opener's name and folder cross over, and only while a window still
  // has it open: Settings gets no file access to it.
  ipcMain.handle('window:opener-workspace', (event) => {
    if (entryOf(event)?.kind !== 'settings') return null;
    const opener = openSettingsOpener();
    return opener ? repoInfo(opener) : null;
  });
  ipcMain.handle('window:set-overlay-colors', (event, colors: { color?: unknown; symbolColor?: unknown } | null) => {
    const window = windowOf(event);
    if ((process.platform !== 'win32' && process.platform !== 'linux') || !window) return;
    if (!isRecord(colors)) return;
    if (typeof colors?.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(colors.color)
      || typeof colors?.symbolColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(colors.symbolColor)) return;
    window.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor });
  });

  // Pull Chrome's cookies into the in-app browser's persistent session so the
  // user stays logged in without signing in again.
  ipcMain.handle('cookies:import-chrome', (_event, domain: unknown) =>
    entryOf(_event) && typeof domain === 'string' ? importChromeCookies(session.fromPartition('persist:neuron-browser'), domain)
      : { success: false, error: 'Not available here.' },
  );

  ipcMain.handle('diagnostics:open-logs', async (event) => {
    if (!entryOf(event)) return { success: false, error: 'Not available here.' };
    const error = await shell.openPath(diagnostics.directory);
    return error ? { success: false, error } : { success: true };
  });
}

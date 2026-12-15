// State and helpers shared by main.ts and the IPC modules beside this file:
// the windows and the workspace each owns, the settings store, and the checks
// every handler makes on its sender. Nothing here imports main.ts.
import { app, dialog } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { WindowKind } from '../../shared/workspace-windows';
import { folderKey, nameOf } from '../recentRepos';
import { createDiagnosticLogger } from '../diagnostic-logger';
import { cacheSettingsReader, createSettingsReader, fileStamp } from '../settings-file';
import { installDirectory, isInsideInstall } from '../workspace-argv';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'node:crypto';

/**
 * Every window, and the workspace it owns.
 *
 * There is no global "active workspace". A request is served against the
 * workspace of the window that sent it, so one window can never read or write
 * another's files, and opening a second workspace cannot disturb the first.
 */
export interface AppWindow {
  window: BrowserWindow;
  kind: WindowKind;
  repo: string | null;
  watcher: { close(): void } | null;
  /** The workspace this window was last told it cannot fully watch, so it is told once. */
  watchLimitNoticed: string | null;
  /** Random, per window: proves a neuron-file:// request came from this window. */
  fileToken: string;
}
export const appWindows = new Map<number, AppWindow>();

export type Sender = Pick<IpcMainEvent | IpcMainInvokeEvent, 'sender' | 'senderFrame'>;
export const entryOf = (event: Sender): AppWindow | null => {
  const entry = appWindows.get(event.sender.id);
  if (!entry || entry.window.isDestroyed()) return null;
  const contents = entry.window.webContents;
  return event.sender === contents && event.senderFrame != null && event.senderFrame === contents.mainFrame ? entry : null;
};
export const windowOf = (event: Sender): BrowserWindow | null => {
  const window = entryOf(event)?.window;
  return window && !window.isDestroyed() ? window : null;
};
/** The workspace of the window that sent this request. A sender that is not one of our windows has none. */
export const repoOf = (event: Sender): string | null => entryOf(event)?.repo ?? null;
export function focusWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
export const diagnostics = createDiagnosticLogger(app.getPath('logs'));

// ==========================================================================
// Settings store — JSON file in userData. Holds the active/recent
// repositories and per-plugin config (including API keys). Never bundled.
// ==========================================================================

export interface Settings {
  repositories: { current: string | null; recent: string[]; names?: Record<string, string> };
  seededDemo?: boolean;
  [key: string]: unknown;
}

export const settingsFile = () => path.join(app.getPath('userData'), 'neuron-settings.json');
export const legacySettingsFile = () => path.join(app.getPath('userData'), 'autonote-settings.json');

// A damaged file is moved aside before anything can write over it, and the
// user is told once, when the app can show a dialog. See ../settings-file.
const settingsReader = createSettingsReader({
  fs,
  file: settingsFile,
  legacyFile: legacySettingsFile,
  notify: (message) => {
    void diagnostics.write({ level: 'warn', category: 'settings.damaged', message });
    void app.whenReady().then(() => dialog.showMessageBox({ type: 'warning', title: 'Neuron', message }));
  },
});

// Kept in memory, but re-read when the file changes on disk (by hand, or by
// anything else that writes it): a stat is far cheaper than a read and parse.
const settingsCache = cacheSettingsReader(
  () => ({ repositories: { current: null, recent: [] }, ...settingsReader.read() } as Settings),
  () => fileStamp(fs.statSync, settingsFile()) ?? `legacy:${fileStamp(fs.statSync, legacySettingsFile()) ?? ''}`,
);
export function readSettings(): Settings {
  return settingsCache.read();
}

export function writeSettingsAtomically(file: string, settings: Record<string, unknown>): void {
  const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* renamed or never created */ }
  }
}

export function writeSettings(settings: Settings): boolean {
  settingsCache.invalidate();
  // The damaged file is still where this would write. Keep it rather than the change.
  if (!settingsReader.canWrite()) return false;
  try {
    writeSettingsAtomically(settingsFile(), settings);
    return true;
  } catch (err) {
    console.error('Failed to persist settings:', err);
    return false;
  }
}

export const safeSettingsKey = (key: unknown): key is string => typeof key === 'string'
  && !['__proto__', 'constructor', 'prototype'].includes(key);
export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null
  && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

// ==========================================================================
// Repository management — the active note root is user-chosen and
// can live anywhere, including a cloud-synced folder.
// ==========================================================================

export const INSTALL_FOLDER_MESSAGE = 'That folder is where Neuron is installed. Updates replace it, so choose another folder for your notes.';

export function isInstallWorkspace(dir: string): boolean {
  return app.isPackaged && isInsideInstall(dir, installDirectory(app.getPath('exe')));
}

export async function refuseInstallWorkspace(dir: string, parent: BrowserWindow | null): Promise<boolean> {
  if (!isInstallWorkspace(dir)) return false;
  const options = { type: 'warning' as const, message: INSTALL_FOLDER_MESSAGE };
  if (parent) await dialog.showMessageBox(parent, options);
  else await dialog.showMessageBox(options);
  return true;
}

/** A folder that can be a workspace right now, or null. */
export function usableRepo(dir: string | null | undefined): string | null {
  return dir && !isInstallWorkspace(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : null;
}

/** The workspace to reopen on launch: the one used last. */
export function savedRepo(): string | null {
  return usableRepo(readSettings().repositories.current);
}

export const CLOUD_HINTS = ['onedrive', 'dropbox', 'google drive', 'icloud', 'box sync'];

export function demoRepoPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'examples', 'demo-repo')
    : path.join(process.cwd(), 'examples', 'demo-repo');
}

export function repoInfo(dir: string) {
  const lower = dir.toLowerCase();
  // In development the demo is in the list, and a workspace copied from it is
  // usually a folder called demo-repo too: two rows reading "demo-repo".
  const base = folderKey(dir) === folderKey(demoRepoPath()) ? 'Demo workspace' : path.basename(dir) || dir;
  return {
    path: dir,
    // By folder, not spelling: a rename made through C:\Notes still names c:\notes\.
    name: nameOf(readSettings().repositories.names, dir) || base,
    cloud: CLOUD_HINTS.some((hint) => lower.includes(hint)),
  };
}

export const isFolder = (dir: string): boolean => {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
};

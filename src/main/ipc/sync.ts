// ==========================================================================
// Sync (Phase 1): one utility process per workspace that is both open and
// configured (D41). Main stays the only workspace writer, through the save
// queue and the journal's required-capture writes (D42).
// ==========================================================================
import { app, dialog, ipcMain, shell, utilityProcess } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { folderKey, listedWorkspaces } from '../recentRepos';
import { capturePreImage, type WriteJournal } from '../journal';
import { SyncHost, type SyncConfig, type StoreLocation } from '../sync/host';
import { IGNORE_FILE } from '../sync/ignore';
import { parseS3Credentials, parseS3Target, S3CredentialStore } from '../sync/s3-setup';
import {
  describeStore, OAuthTokens, oauthAccess, parseNeuronTarget, parseOAuthOverrides, parseStoreTarget, providerFor,
  sameOAuthStore, signIn, signOut, storeOf, STORE_NAMES, tokenStoreFor, type OAuthOverrides,
} from '../sync/store-setup';
import { createWorkspaceIO } from '../sync/workspace-io';
import { WebDavRunner, forgetWebDavState } from '../sync/webdav-runner';
import { WebDavScheduler } from '../sync/webdav-scheduler';
import { parsePlainCloudConfig, type PlainCloudConfig } from '../sync/plain-cloud-target';
import { PlainCloudRunner } from '../sync/plain-cloud-runner';
import { disconnectPlainCloud } from '../sync/plain-cloud-auth';
import { parseWebDavTarget, parseWebDavCredentials, WebDavCredentialStore, type WebDavTarget } from '../sync/webdav-setup';
import { WebDavClient, probeWebDav } from '../sync/webdav-client';
import { confirmServerCertificate, discoverSpki } from '../sync/sync-network';
import type { S3StoreConfig } from '../sync/types';
import { openSafe } from '../safe-fs';
import { listProviderConflicts, compareProviderConflict, resolveProviderConflict } from '../sync/provider-conflicts';
import { listWorkspaceConflicts, compareWorkspaceConflict, keepConflictVersion, keepOriginalVersion } from '../sync/conflicts';
import {
  appWindows, entryOf, diagnostics, readSettings, writeSettings, isInstallWorkspace, usableRepo, CLOUD_HINTS, repoInfo, isFolder,
  type AppWindow, type Sender,
} from './context';
import { saveQueue } from './notes';
import { secretCodec } from './settings';
import { plainCloudConnecting, registerPlainCloudIpc } from './plain-cloud';

let writeJournal: WriteJournal | null = null;
export const syncHosts = new Map<string, { dir: string; host: SyncHost }>();
export const mirrorHosts = new Map<string, { dir: string; host: WebDavScheduler; config: string; cloud: boolean }>();
const mirrorDrains = new Map<string, Promise<void>>();
const lastSuccess = new Map<string, number>();
// ponytail: 5 s reuse so each status event does not walk the whole workspace; actions clear it.
const conflictCounts = new Map<string, { at: number; paths: Promise<string[]> }>();
function diskConflictPaths(repo: string): Promise<string[]> {
  const key = folderKey(repo), hit = conflictCounts.get(key);
  if (hit && Date.now() - hit.at < 5_000) return hit.paths;
  const paths = listWorkspaceConflicts(repo).then(groups => groups.flatMap(g => g.copies.map(c => c.path)), () => []);
  conflictCounts.set(key, { at: Date.now(), paths });
  return paths;
}
let stoppingSync = false;

function syncScheduleMs(dir: string): number {
  if (mirrorConfigOf(dir)) return 300_000;
  const store = syncConfigOf(dir)?.store;
  if (!store) return 0;
  if (typeof store !== 'string' && store.kind === 'peer') return 60_000;
  return typeof store === 'string' ? 600_000 : 300_000;
}

/** Saved by WebDAV setup; malformed targets never reach the network. */
function webDavConfigOf(dir: string): { target: WebDavTarget; label: string } | null {
  const all = readSettings().sync as { workspaces?: Record<string, unknown> } | undefined;
  const entry = all?.workspaces?.[folderKey(dir)] as Record<string, unknown> | undefined;
  if (!entry || entry.kind !== 'webdav' || typeof entry.label !== 'string' || !entry.label || entry.label.length > 48) return null;
  try { return { target: parseWebDavTarget(entry.target, true), label: entry.label }; } catch { return null; }
}

function plainCloudConfigOf(dir: string): PlainCloudConfig | null {
  const all = readSettings().sync as { workspaces?: Record<string, unknown> } | undefined;
  return parsePlainCloudConfig(all?.workspaces?.[folderKey(dir)]);
}

const mirrorConfigOf = (dir: string) => webDavConfigOf(dir) ?? plainCloudConfigOf(dir);
const mirrorInUse = (dir: string) => mirrorConfigOf(dir) || plainCloudConnecting(dir);

export function stopSync(): void {
  stoppingSync = true;
  for (const { host } of syncHosts.values()) host.stop();
  syncHosts.clear();
  for (const { host } of mirrorHosts.values()) void host.stop();
  mirrorHosts.clear();
}

export function syncFileChanged(dir: string): void {
  const key = folderKey(dir);
  syncHosts.get(key)?.host.touch();
  mirrorHosts.get(key)?.host.touch();
}

/** The journal sync writes through; set once the app is ready. */
export function setWriteJournal(journal: WriteJournal): void {
  writeJournal = journal;
}

/**
 * D39: no sync phase ships before its security gates pass (T-080d). Until then
 * sync runs in development builds only, or in a packaged build started with
 * NEURON_EXPERIMENTAL_SYNC=1 by someone who means to try it.
 */
function syncEnabled(): boolean {
  return !app.isPackaged || process.env.NEURON_EXPERIMENTAL_SYNC === '1';
}

/** A workspace folder's saved sync settings (the main-only `sync` key), or null. */
function syncConfigOf(dir: string): SyncConfig | null {
  const all = readSettings().sync;
  const workspaces = all && typeof all === 'object' ? (all as { workspaces?: unknown }).workspaces : undefined;
  const key = folderKey(dir);
  const entry = workspaces && typeof workspaces === 'object' && Object.hasOwn(workspaces, key) ? (workspaces as Record<string, unknown>)[key] : undefined;
  if (!entry || typeof entry !== 'object') return null;
  const { workspaceId, store, label } = entry as Record<string, unknown>;
  const location = storeOf(store);
  return typeof workspaceId === 'string' && location && typeof label === 'string' ? { workspaceId, store: location, label } : null;
}

/** The S3 access keys, keychain-wrapped in <userData>/sync/credentials.json. */
const s3Keys = () => new S3CredentialStore(app.getPath('userData'), secretCodec());

/** Dev builds only: the e2e points the OAuth token endpoints and API at loopback fakes (each checked loopback http). */
function testOAuth(): OAuthOverrides | undefined {
  const text = process.env.NEURON_SYNC_TEST_OAUTH;
  return text && !app.isPackaged ? parseOAuthOverrides(text) : undefined;
}

/** `.neuron/sync-ignore`, or '' when there is none. Unreadable stops the pass: never sync what was meant to stay. */
async function readSyncIgnore(dir: string): Promise<string> {
  let handle: fs.promises.FileHandle;
  try { handle = await openSafe(dir, path.join(dir, IGNORE_FILE)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    if ((await handle.stat()).size > 1024 * 1024) throw new Error(`${IGNORE_FILE} is larger than 1 MB`);
    return await handle.readFile('utf-8');
  } finally { await handle.close(); }
}

function newSyncHost(dir: string, journal: WriteJournal): SyncHost {
  const lower = dir.toLowerCase();
  return new SyncHost({
    spawn: () => {
      // dist/main/sync/worker.js, beside this module's folder.
      const child = utilityProcess.fork(path.join(__dirname, '..', 'sync', 'worker.js'), [], { serviceName: 'Neuron Sync' });
      return {
        port: { postMessage: (message) => child.postMessage(message), onMessage: (listener) => child.on('message', listener) },
        kill: () => { child.kill(); },
        onExit: (listener) => { child.on('exit', listener); },
      };
    },
    io: createWorkspaceIO({ root: dir, journal, queue: saveQueue, trash: (file) => shell.trashItem(file) }),
    readIgnore: () => readSyncIgnore(dir),
    userData: app.getPath('userData'),
    codec: secretCodec(),
    // In memory to the sync process only. A workspace that syncs gets them only for the store setup saved.
    s3Credentials: async (config) => s3Keys().forStore(folderKey(dir), config, syncConfigOf(dir) !== null),
    // OneDrive/Dropbox: an access token for the store this workspace signed in to, nothing else.
    oauthToken: (config, staleRef) => oauthAccess(app.getPath('userData'), secretCodec(), folderKey(dir), config, staleRef, testOAuth()),
    // Q19: warn, do not block.
    warning: CLOUD_HINTS.some((hint) => lower.includes(hint))
      ? 'This workspace is inside a folder another service already syncs (such as OneDrive or Dropbox). Two services changing the same files can conflict; choose one.'
      : undefined,
    onStatus: (status) => {
      if (status.state === 'idle') lastSuccess.set(folderKey(dir), status.lastPass ?? Date.now());
      notifySyncChanged();
      // No paths or content in the log (design §8.1 V16): the state and reason only.
      if (status.state === 'alarm' || status.state === 'paused') void diagnostics.write({ level: 'warn', category: 'sync.status', message: `${status.state}: ${status.reason ?? ''}` });
    },
  });
}

/** Save or clear one workspace's sync settings in the main-only `sync` key. */
function saveSyncConfig(dir: string, config: SyncConfig | PlainCloudConfig | null): boolean {
  if (config && 'store' in config && typeof config.store !== 'string' && config.store.kind === 'peer') {
    const store = storeOf(config.store);
    if (!store) return false;
    config = { ...config, store };
  }
  const settings = readSettings();
  const all = settings.sync && typeof settings.sync === 'object' ? settings.sync as { workspaces?: Record<string, SyncConfig> } : {};
  const workspaces: Record<string, unknown> = { ...(all.workspaces && typeof all.workspaces === 'object' ? all.workspaces : {}) };
  if (config) workspaces[folderKey(dir)] = 'store' in config && typeof config.store === 'string' ? { ...config, store: { kind: 'folder', path: config.store } } : config;
  else delete workspaces[folderKey(dir)];
  settings.sync = { ...all, workspaces };
  if (!writeSettings(settings)) return false;
  // From now on the saved S3 key goes to this store only.
  if (config && 'store' in config && typeof config.store !== 'string' && config.store.kind === 's3') {
    try { s3Keys().bind(folderKey(dir), config.store); } catch { /* a damaged credentials file: start refuses, with its message */ }
  }
  return true;
}

/**
 * Refuse a second folder on this computer for the same synced workspace: both
 * would share one device log and one local state (userData/sync/<workspaceId>).
 */
function syncIdConflict(dir: string, workspaceId: string): string | null {
  const all = readSettings().sync;
  const workspaces = all && typeof all === 'object' ? (all as { workspaces?: Record<string, SyncConfig> }).workspaces : undefined;
  if (!workspaces || typeof workspaces !== 'object') return null;
  for (const [key, config] of Object.entries(workspaces)) {
    if (key !== folderKey(dir) && config && config.workspaceId === workspaceId) {
      return 'Another workspace folder on this computer already syncs with that sync folder. A workspace can sync to one folder per computer.';
    }
  }
  return null;
}

/** The workspace's running host, or a short-lived one for setup; stopped afterwards if short-lived. */
async function withSyncHost<T>(dir: string, task: (host: SyncHost) => Promise<T>): Promise<T> {
  const running = syncHosts.get(folderKey(dir))?.host;
  if (running) return task(running);
  if (!writeJournal) throw new Error('Sync is not ready yet.');
  const host = newSyncHost(dir, writeJournal);
  try { return await task(host); } finally { host.stop(); }
}

/** Broadcast that some workspace's sync state changed; windows ask again. */
function notifySyncChanged(): void {
  for (const entry of appWindows.values()) if (!entry.window.isDestroyed()) entry.window.webContents.send('sync:changed');
}

/** Recovery keys made by setup, until the user types part of one back. Only main holds them. */
const pendingSyncSetup = new Map<string, { config: SyncConfig; recoveryKey: string }>();
const recoveryTail = (key: string) => key.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(-10);
const deviceLabel = () => (os.hostname().replace(/[\p{Cc}]/gu, '').trim().slice(0, 48) || 'This computer');

/**
 * The Settings window's main frame, and a workspace Neuron already knows. Sync
 * setup is only there: that window loads no plugins (P0-8), and a renderer
 * plugin in a workspace window must never be able to point sync anywhere.
 */
function syncTarget(event: Sender, dir: unknown): { entry: AppWindow; dir: string } | null {
  const entry = entryOf(event);
  if (!entry || entry.kind !== 'settings' || typeof dir !== 'string' || !syncEnabled()) return null;
  const known = readSettings().repositories.recent.find((p) => typeof p === 'string' && folderKey(p) === folderKey(dir));
  return known && usableRepo(known) ? { entry, dir: known } : null;
}

/** A folder main asks the user for: empty for a new store, and never inside the workspace (or around it). */
async function chooseSyncFolder(entry: AppWindow, dir: string, purpose: 'create' | 'join'): Promise<{ store?: string; error?: string }> {
  const result = await dialog.showOpenDialog(entry.window, {
    title: purpose === 'create' ? 'Choose an empty folder to keep the encrypted sync copy in' : 'Choose the sync folder your other device set up',
    buttonLabel: purpose === 'create' ? 'Use this folder' : 'Join',
    properties: ['openDirectory', 'createDirectory'],
  });
  const store = result.canceled ? undefined : result.filePaths[0];
  if (!store) return {};
  const inside = (child: string, parent: string) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  try {
    const realStore = fs.realpathSync(store), realDir = fs.realpathSync(dir);
    if (inside(realStore, realDir) || inside(realDir, realStore)) return { error: 'The sync folder must be outside the workspace, and the workspace outside it.' };
    return { store: realStore };
  } catch {
    return { error: 'That folder cannot be used.' };
  }
}

/** Where setup, join or pairing goes: the store Settings sent (S3, OneDrive, Dropbox, Neuron Server), or else a folder main asks for. */
async function chooseStore(entry: AppWindow, dir: string, purpose: 'create' | 'join', target: unknown): Promise<{ store?: StoreLocation; error?: string }> {
  if (target === undefined) return chooseSyncFolder(entry, dir, purpose);
  try {
    const store = parseStoreTarget(target, testOAuth());
    if (store.kind === 'graph' || store.kind === 'dropbox' || store.kind === 'drive') {
      const signed = OAuthTokens.signedIn(app.getPath('userData'), folderKey(dir));
      if (!signed || !sameOAuthStore(signed, store)) return { error: `Sign in to ${STORE_NAMES[store.kind]} with this client ID first.` };
    }
    return { store: store.kind === 's3' ? await confirmS3Certificate(store) : store };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

async function confirmS3Certificate(config: S3StoreConfig): Promise<S3StoreConfig> {
  if (!config.spkiPin) return config;
  return { ...config, certificatePem: await confirmServerCertificate(new URL(config.endpoint), config.spkiPin) };
}

/** A running host was given the old S3 key: start it again with the new one. */
function restartSync(dir: string): void {
  const running = syncHosts.get(folderKey(dir));
  if (!running) return;
  running.host.stop();
  syncHosts.delete(folderKey(dir));
  reconcileSync();
}

// Pairing, this device joining (design §2.3). Its host lives for the whole
// exchange: the nonce stays in main between the person's steps.
const pairingHosts = new Map<string, SyncHost>();

/** Actions on a running sync: the workspace must be configured and open in a window. */
function runningSync(event: Sender, dir: unknown): SyncHost | null {
  const target = syncTarget(event, dir);
  return target ? syncHosts.get(folderKey(target.dir))?.host ?? null : null;
}
const syncAction = (run: (host: SyncHost, arg: unknown) => Promise<unknown>) => async (event: IpcMainInvokeEvent, dir: unknown, arg?: unknown) => {
  const host = runningSync(event, dir);
  if (!host) return { success: false, error: 'Open this workspace to sync it.' };
  try { await run(host, arg); return { success: true }; }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  finally { notifySyncChanged(); }
};

/** Start sync for configured workspaces a window shows; stop it for the rest. */
export function reconcileSync(): void {
  const journal = writeJournal;
  if (!journal || !syncEnabled()) return;
  if (stoppingSync) return;
  const shown = new Map<string, string>();
  for (const entry of appWindows.values()) if (entry.kind === 'workspace' && entry.repo) shown.set(folderKey(entry.repo), entry.repo);
  for (const [key, { dir, host }] of syncHosts) {
    if (shown.has(key) && syncConfigOf(dir)) continue;
    host.stop();
    syncHosts.delete(key);
  }
  for (const [key, { dir, host, config }] of mirrorHosts) {
    if (shown.has(key) && JSON.stringify(mirrorConfigOf(dir)) === config) continue;
    mirrorHosts.delete(key);
    const drained = host.stop();
    mirrorDrains.set(key, drained);
    void drained.then(() => {
      mirrorDrains.delete(key);
      reconcileSync();
      if (!stoppingSync) notifySyncChanged();
    });
  }
  for (const [key, dir] of shown) {
    if (mirrorDrains.has(key)) continue;
    const mirror = mirrorConfigOf(dir);
    if (mirror && !mirrorHosts.has(key) && !syncHosts.has(key)) {
      const deps = { root: dir, journal, queue: saveQueue, trash: (file: string) => shell.trashItem(file) };
      const auth = { userData: app.getPath('userData'), codec: secretCodec() };
      const runner = 'kind' in mirror
        ? new PlainCloudRunner({ ...auth, overrides: testOAuth() }, mirror, key, deps)
        : new WebDavRunner({ ...deps, ...auth, ...mirror }, key);
      const cloud = runner instanceof PlainCloudRunner;
      const host = new WebDavScheduler({ run: signal => runner.run(signal), list: () => runner.list(), onStatus: (status) => {
        if (status.state === 'idle') lastSuccess.set(key, status.lastPass ?? Date.now());
        for (const entry of appWindows.values()) {
          if (!cloud && entry.kind === 'workspace' && entry.repo && folderKey(entry.repo) === key && !entry.window.isDestroyed()) entry.window.webContents.send('webdav:status', status);
        }
        notifySyncChanged();
      } });
      mirrorHosts.set(key, { dir, host, config: JSON.stringify(mirror), cloud });
      host.start();
    }
    if (syncHosts.has(key) || mirror) continue;
    const config = syncConfigOf(dir);
    if (!config) continue;
    const host = newSyncHost(dir, journal);
    syncHosts.set(key, { dir, host });
    host.start(config).catch((error) => void diagnostics.write({ level: 'warn', category: 'sync.start', message: error instanceof Error ? error.message : String(error) }));
  }
}

export function registerSyncIpc(): void {
  registerPlainCloudIpc({
    target: syncTarget, save: saveSyncConfig, label: deviceLabel, overrides: testOAuth,
    occupied: (dir) => !!(syncConfigOf(dir) || mirrorConfigOf(dir) || pendingSyncSetup.has(folderKey(dir)) || pairingHosts.has(folderKey(dir))),
    changed: () => { reconcileSync(); notifySyncChanged(); },
  });
  // D45: focus starts a short burst of passes for an S3 store (a folder store ignores it).
  app.on('browser-window-focus', (_event, window) => {
    for (const entry of appWindows.values()) {
      if (entry.window === window && entry.kind === 'workspace' && entry.repo) {
        syncHosts.get(folderKey(entry.repo))?.host.focus();
        mirrorHosts.get(folderKey(entry.repo))?.host.focus();
      }
    }
  });

  // A workspace window's own sync state, for its status bar: state, schedule, and disk-derived conflict count.
  ipcMain.handle('sync:status', async (event) => {
    const entry = entryOf(event);
    if (!entry || entry.kind !== 'workspace' || !entry.repo) return null;
    const key = folderKey(entry.repo);
    const status = syncHosts.get(key)?.host.current() ?? mirrorHosts.get(key)?.host.current();
    const providers = await listProviderConflicts(entry.repo);
    const diskConflicts = await diskConflictPaths(entry.repo);
    const conflicts = new Set([...(status?.conflictFiles ?? []), ...diskConflicts, ...providers]).size;
    const lastSuccessAt = lastSuccess.get(key) ?? (status?.state === 'idle' ? status.lastPass ?? null : null);
    const scheduleMs = status ? syncScheduleMs(entry.repo) : 0;
    return status || conflicts ? { state: status?.state ?? null, reason: status?.reason ?? null, conflicts, lastSuccessAt, scheduleMs } : null;
  });

  const conflictRepo = (event: Sender): string | null => {
    const entry = entryOf(event);
    return entry && entry.kind === 'workspace' && entry.repo ? entry.repo : null;
  };
  ipcMain.handle('conflicts:list', async (event) => {
    const repo = conflictRepo(event);
    if (!repo) return { success: false, groups: [], error: 'No workspace is open.' };
    try { return { success: true, groups: await listWorkspaceConflicts(repo) }; }
    catch (error) { return { success: false, groups: [], error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('conflicts:compare', async (event, copy: unknown) => {
    const repo = conflictRepo(event);
    if (!repo || typeof copy !== 'string') return { success: false, error: 'Conflict is unavailable.' };
    try { return { success: true, comparison: await compareWorkspaceConflict(repo, copy) }; }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('conflicts:keep-copy', async (event, copy: unknown) => {
    const repo = conflictRepo(event);
    if (!repo || typeof copy !== 'string') return { success: false, error: 'Conflict is unavailable.' };
    try {
      const result = await keepConflictVersion({
        root: repo, queue: saveQueue, capturePreImage,
        trash: (file) => shell.trashItem(file),
      }, copy);
      conflictCounts.delete(folderKey(repo));
      notifySyncChanged();
      return { success: true, ...result };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('conflicts:keep-original', async (event, copy: unknown) => {
    const repo = conflictRepo(event);
    if (!repo || typeof copy !== 'string') return { success: false, error: 'Conflict is unavailable.' };
    try {
      const result = await keepOriginalVersion({
        root: repo, queue: saveQueue, capturePreImage,
        trash: (file) => shell.trashItem(file),
      }, copy);
      conflictCounts.delete(folderKey(repo));
      notifySyncChanged();
      return { success: true, ...result };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  ipcMain.handle('webdav:now', async (event, ...args: unknown[]) => {
    const entry = entryOf(event);
    if (args.length || !entry || entry.kind !== 'workspace' || !entry.repo || !syncEnabled()) return { success: false, error: 'Not available here.' };
    const running = mirrorHosts.get(folderKey(entry.repo));
    const host = running && !running.cloud ? running.host : undefined;
    if (!host) return { success: false, error: 'WebDAV is not running for this workspace.' };
    const status = await host.pass();
    return status.state === 'paused' || status.state === 'alarm' ? { success: false, error: status.reason } : { success: true };
  });

  // Whether this build offers sync at all: Settings hides the section when not.
  ipcMain.handle('sync:available', (event) => entryOf(event)?.kind === 'settings' && syncEnabled());

  const listRows = (includeSync: boolean) => {
    const shown = new Set([...appWindows.values()].filter((e) => e.kind === 'workspace' && e.repo).map((e) => folderKey(e.repo!)));
    const recent = readSettings().repositories.recent.filter((p) => typeof p === 'string' && !isInstallWorkspace(p));
    return Promise.all(listedWorkspaces(recent, null, null).map(async ({ dir }) => {
      const key = folderKey(dir);
      const config = includeSync ? syncConfigOf(dir) : null;
      const dav = includeSync ? webDavConfigOf(dir) : null;
      const cloud = includeSync ? plainCloudConfigOf(dir) : null;
      const store = config?.store;
      return {
        ...repoInfo(dir), missing: !isFolder(dir), open: shown.has(key),
        store: cloud ? `${STORE_NAMES[cloud.target.provider.kind]} · ${cloud.target.folder}` : dav ? dav.target.url : store === undefined ? null : typeof store === 'string' ? store : describeStore(store),
        storeKind: cloud ? `plain-${cloud.target.provider.kind}` : dav ? 'webdav' : store === undefined ? null : typeof store === 'string' ? 'folder' : store.kind,
        // Whether an S3 key is saved, and which OneDrive/Dropbox app is signed in; no key or token leaves main.
        s3Key: includeSync && s3Keys().has(key),
        oauth: includeSync ? ((s) => s && { kind: s.kind, clientId: s.clientId ?? '' })(OAuthTokens.signedIn(app.getPath('userData'), key)) : null,
        pending: includeSync ? pendingSyncSetup.get(key)?.recoveryKey ?? null : null,
        status: includeSync ? syncHosts.get(key)?.host.current() ?? mirrorHosts.get(key)?.host.current() ?? null : null,
        providerConflicts: isFolder(dir) ? await listProviderConflicts(dir) : [],
      };
    }));
  };
  ipcMain.handle('sync:list', (event) => {
    const entry = entryOf(event);
    if (!entry || entry.kind !== 'settings' || !syncEnabled()) return [];
    return listRows(true);
  });
  ipcMain.handle('sync:provider-list', (event) => entryOf(event)?.kind === 'settings' ? listRows(false) : []);

  const providerTarget = (event: Sender, dir: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || typeof dir !== 'string') return null;
    const known = readSettings().repositories.recent.find((p) => typeof p === 'string' && folderKey(p) === folderKey(dir));
    return known && usableRepo(known) ? known : null;
  };
  ipcMain.handle('sync:provider-compare', async (event, dir: unknown, copy: unknown) => {
    const root = providerTarget(event, dir);
    try {
      if (!root || typeof copy !== 'string') throw new Error('Conflict is unavailable.');
      return { success: true, comparison: await compareProviderConflict(root, copy) };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('sync:provider-resolve', async (event, dir: unknown, copy: unknown, original: unknown, choice: unknown, mineHash: unknown, theirsHash: unknown) => {
    const root = providerTarget(event, dir);
    try {
      if (!root || !writeJournal || typeof copy !== 'string' || typeof original !== 'string' || typeof choice !== 'string' || typeof mineHash !== 'string' || typeof theirsHash !== 'string') throw new Error('Conflict is unavailable.');
      await resolveProviderConflict(root, copy, original, choice as 'mine' | 'theirs' | 'both', mineHash, theirsHash, writeJournal, saveQueue);
      notifySyncChanged();
      return { success: true };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  // Settings only: the key a server presents, to confirm before setup. null when the certificate
  // is publicly trusted (or for loopback http), so setup needs no pin.
  ipcMain.handle('webdav:fingerprint', async (event, dir: unknown, rawTarget: unknown, ...extra: unknown[]) => {
    const workspace = syncTarget(event, dir);
    if (!workspace || extra.length) return { success: false, error: 'Not available here.' };
    try {
      const target = parseWebDavTarget(rawTarget);
      if (target.spkiPin) throw new Error('Invalid WebDAV settings.');
      const url = new URL(target.url);
      if (url.protocol !== 'https:') return { success: true, fingerprint: null };
      const { pin, trusted } = await discoverSpki(url);
      return { success: true, fingerprint: trusted ? null : pin };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  ipcMain.handle('webdav:setup', async (event, dir: unknown, rawTarget: unknown, rawCredentials: unknown, ...extra: unknown[]) => {
    const workspace = syncTarget(event, dir);
    if (!workspace || extra.length) return { success: false, error: 'Not available here.' };
    if (syncConfigOf(workspace.dir) || mirrorInUse(workspace.dir) || (pendingSyncSetup.has(folderKey(workspace.dir)) || pairingHosts.has(folderKey(workspace.dir)))) return { success: false, error: 'This workspace already syncs.' };
    try {
      const location = parseWebDavTarget(rawTarget), credentials = parseWebDavCredentials(rawCredentials);
      const keys = new WebDavCredentialStore(app.getPath('userData'), secretCodec());
      const key = folderKey(workspace.dir);
      await mirrorDrains.get(key);
      const target = location.spkiPin
        ? { ...location, certificatePem: await confirmServerCertificate(new URL(location.url), location.spkiPin) }
        : location;
      if (folderKey(workspace.dir) !== key) throw new Error('The workspace folder changed while setting up WebDAV.');
      await probeWebDav(new WebDavClient(target.url, credentials.username, credentials.password, target));
      // Recheck after the network probe, which may overlap another setup.
      if (syncConfigOf(workspace.dir) || mirrorInUse(workspace.dir) || (pendingSyncSetup.has(folderKey(workspace.dir)) || pairingHosts.has(folderKey(workspace.dir)))) throw new Error('This workspace already syncs.');
      if (folderKey(workspace.dir) !== key) throw new Error('The workspace folder changed while setting up WebDAV.');
      forgetWebDavState(app.getPath('userData'), workspace.dir);
      keys.save(key, target, credentials);
      const settings = readSettings();
      const all = settings.sync && typeof settings.sync === 'object' ? settings.sync as { workspaces?: Record<string, unknown> } : {};
      settings.sync = { ...all, workspaces: { ...all.workspaces, [key]: { kind: 'webdav', target, label: deviceLabel() } } };
      if (!writeSettings(settings)) { keys.clear(key); throw new Error('Could not save sync settings.'); }
      reconcileSync(); notifySyncChanged();
      return { success: true };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  ipcMain.handle('sync:setup', async (event, dir: unknown, s3?: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Sync can only be set up from Settings, for a workspace Neuron knows.' };
    if (syncConfigOf(target.dir) || mirrorInUse(target.dir)) return { success: false, error: 'This workspace already syncs.' };
    const chosen = await chooseStore(target.entry, target.dir, 'create', s3);
    if (!chosen.store) return { success: false, error: chosen.error };
    try {
      const made = await withSyncHost(target.dir, (host) => host.create(chosen.store!, deviceLabel()));
      if (mirrorInUse(target.dir)) throw new Error('This workspace already syncs.');
      pendingSyncSetup.set(folderKey(target.dir), made);
      notifySyncChanged();
      // Shown once, here only. Main checks the typed-back part before anything is saved.
      return { success: true, recoveryKey: made.recoveryKey };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('sync:confirm', (event, dir: unknown, typed: unknown) => {
    const target = syncTarget(event, dir);
    const pending = target && pendingSyncSetup.get(folderKey(target.dir));
    if (!target || !pending) return { success: false, error: 'Nothing is waiting to be confirmed.' };
    if (typeof typed !== 'string' || recoveryTail(typed) !== recoveryTail(pending.recoveryKey)) return { success: false, error: 'That does not match the end of the recovery key.' };
    if (!saveSyncConfig(target.dir, pending.config)) return { success: false, error: 'Settings could not be saved.' };
    pendingSyncSetup.delete(folderKey(target.dir));
    reconcileSync();
    notifySyncChanged();
    return { success: true };
  });

  ipcMain.handle('sync:cancel', (event, dir: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false };
    pendingSyncSetup.delete(folderKey(target.dir));
    notifySyncChanged();
    return { success: true };
  });

  ipcMain.handle('sync:join', async (event, dir: unknown, recoveryKey: unknown, s3?: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Sync can only be set up from Settings, for a workspace Neuron knows.' };
    if (typeof recoveryKey !== 'string' || recoveryKey.length > 200) return { success: false, error: 'Enter the recovery key.' };
    if (syncConfigOf(target.dir) || mirrorInUse(target.dir)) return { success: false, error: 'This workspace already syncs.' };
    const chosen = await chooseStore(target.entry, target.dir, 'join', s3);
    if (!chosen.store) return { success: false, error: chosen.error };
    try {
      const config = await withSyncHost(target.dir, (host) => host.join(chosen.store!, recoveryKey, deviceLabel()));
      if (mirrorInUse(target.dir)) throw new Error('This workspace already syncs.');
      const conflict = syncIdConflict(target.dir, config.workspaceId);
      if (conflict) return { success: false, error: conflict };
      if (!saveSyncConfig(target.dir, config)) return { success: false, error: 'Settings could not be saved.' };
      reconcileSync();
      notifySyncChanged();
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('sync:pair-new', async (event, dir: unknown, action: unknown, s3?: unknown) => {
    const target = syncTarget(event, dir);
    if (!target || typeof action !== 'string') return { success: false, error: 'Not available here.' };
    const key = folderKey(target.dir);
    try {
      if (action === 'start') {
        if (syncConfigOf(target.dir) || mirrorInUse(target.dir)) return { success: false, error: 'This workspace already syncs.' };
        if (!writeJournal) return { success: false, error: 'Sync is not ready yet.' };
        const chosen = await chooseStore(target.entry, target.dir, 'join', s3);
        if (!chosen.store) return { success: false, error: chosen.error };
        if (mirrorInUse(target.dir)) return { success: false, error: 'This workspace already syncs.' };
        // A new start replaces an old one: its request leaves the mailbox first.
        const previous = pairingHosts.get(key);
        if (previous) { pairingHosts.delete(key); await previous.pairNewCancel().catch(() => undefined); previous.stop(); }
        if (mirrorInUse(target.dir)) return { success: false, error: 'This workspace already syncs.' };
        const host = newSyncHost(target.dir, writeJournal);
        pairingHosts.set(key, host);
        await host.pairNewStart(chosen.store, deviceLabel());
        return { success: true, state: 'waiting' };
      }
      const host = pairingHosts.get(key);
      if (!host) return { success: false, error: 'No pairing is in progress.' };
      if (action === 'confirm') { host.pairNewConfirm(); return { success: true }; }
      if (action === 'cancel') { pairingHosts.delete(key); await host.pairNewCancel().finally(() => host.stop()); return { success: true }; }
      if (action !== 'poll') return { success: false, error: 'Unknown action.' };
      const step = await host.pairNewPoll();
      if (step.state === 'added' && step.config) {
        pairingHosts.delete(key);
        host.stop();
        if (mirrorInUse(target.dir)) throw new Error('This workspace already syncs.');
        const conflict = syncIdConflict(target.dir, step.config.workspaceId);
        if (conflict) return { success: false, error: conflict };
        if (!saveSyncConfig(target.dir, step.config)) return { success: false, error: 'Settings could not be saved.' };
        reconcileSync();
        notifySyncChanged();
      }
      if (step.state === 'cancelled') { pairingHosts.delete(key); host.stop(); }
      return { success: true, state: step.state, code: step.code };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Pairing, a device that already syncs adding the new one.
  ipcMain.handle('sync:pair-add', async (event, dir: unknown, action: unknown, sid?: unknown) => {
    const host = runningSync(event, dir);
    if (!host || typeof action !== 'string') return { success: false, error: 'Open this workspace to sync it.' };
    if (action !== 'list' && (typeof sid !== 'string' || !/^[0-9a-f]{32}$/.test(sid))) return { success: false, error: 'Invalid request.' };
    try {
      if (action === 'list') return { success: true, requests: await host.pairRequests() };
      if (action === 'accept') { await host.pairAddAccept(sid as string); return { success: true }; }
      if (action === 'poll') return { success: true, ...(await host.pairAddPoll(sid as string)) };
      if (action === 'approve') { await host.pairAddApprove(sid as string); notifySyncChanged(); return { success: true }; }
      if (action === 'cancel') { await host.pairAddCancel(sid as string); return { success: true }; }
      return { success: false, error: 'Unknown action.' };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // The workspace's devices (verified registry), and removing one with key rotation.
  ipcMain.handle('sync:devices', async (event, dir: unknown) => {
    const host = runningSync(event, dir);
    if (!host) return { success: false, error: 'Open this workspace to sync it.' };
    try { return { success: true, ...(await host.devices()) }; }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('sync:remove-device', async (event, dir: unknown, deviceId: unknown, recoveryKey: unknown) => {
    const host = runningSync(event, dir);
    if (!host) return { success: false, error: 'Open this workspace to sync it.' };
    if (typeof deviceId !== 'string' || !/^[0-9a-f]{32}$/.test(deviceId)) return { success: false, error: 'Invalid device.' };
    if (typeof recoveryKey !== 'string' || recoveryKey.length > 200) return { success: false, error: 'Enter the recovery key.' };
    try { await host.removeDevice(deviceId, recoveryKey); notifySyncChanged(); return { success: true }; }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  // S3 access key: write-only. Settings learns "saved / not saved" from sync:list, never the key.
  ipcMain.handle('sync:s3-save-key', (event, dir: unknown, credentials: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    const parsed = parseS3Credentials(credentials);
    if (!parsed) return { success: false, error: 'Enter the access key ID and the secret access key.' };
    try {
      s3Keys().save(folderKey(target.dir), parsed);
      const config = syncConfigOf(target.dir);
      // A workspace that already syncs: the new key is for its store, and a running sync restarts with it.
      if (config && typeof config.store !== 'string' && config.store.kind === 's3') s3Keys().bind(folderKey(target.dir), config.store);
      restartSync(target.dir);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally { notifySyncChanged(); }
  });
  ipcMain.handle('sync:s3-clear-key', (event, dir: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    try { s3Keys().clear(folderKey(target.dir)); restartSync(target.dir); return { success: true }; }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
    finally { notifySyncChanged(); }
  });
  // "Test connection": the setup check (conditional writes honoured) with the saved key; the exact refusal comes back.
  ipcMain.handle('sync:s3-test', async (event, dir: unknown, s3: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    try {
      const config = await confirmS3Certificate(parseS3Target(s3));
      await withSyncHost(target.dir, (host) => host.probe(config));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // OneDrive / Dropbox: sign in through the system browser with the client id typed in Settings.
  // The tokens stay in main (keychain-wrapped); Settings learns only "signed in" from sync:list.
  ipcMain.handle('sync:oauth-sign-in', async (event, dir: unknown, oauth: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    try {
      const config = parseStoreTarget(oauth, testOAuth());
      if (config.kind !== 'graph' && config.kind !== 'dropbox' && config.kind !== 'drive') return { success: false, error: 'Not a OneDrive, Dropbox or Google Drive store configuration.' };
      const userData = app.getPath('userData'), key = folderKey(target.dir);
      // A new sign-in replaces the old one, which is revoked first.
      if (OAuthTokens.signedIn(userData, key)) await signOut(userData, secretCodec(), key, testOAuth());
      await signIn(providerFor(config, testOAuth()), tokenStoreFor(userData, secretCodec(), key, config), (url) => shell.openExternal(url));
      restartSync(target.dir);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally { notifySyncChanged(); }
  });
  ipcMain.handle('sync:oauth-sign-out', async (event, dir: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    try {
      const revoked = await signOut(app.getPath('userData'), secretCodec(), folderKey(target.dir), testOAuth());
      restartSync(target.dir);
      return { success: true, ...(revoked ? {} : { error: 'Signed out here. The provider could not be told; remove Neuron\'s access in your account settings.' }) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally { notifySyncChanged(); }
  });
  // Neuron Server: enrol this device with a one-time token (used once, never kept), and "Test connection".
  ipcMain.handle('sync:neuron-enroll', async (event, dir: unknown, server: unknown, token: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    if (typeof token !== 'string' || !token.trim() || token.length > 200) return { success: false, error: 'Enter the enrolment token from the server.' };
    try {
      const config = parseNeuronTarget(server);
      return { success: true, enrolled: await withSyncHost(target.dir, (host) => host.enroll(config, token.trim())) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle('sync:store-test', async (event, dir: unknown, store: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    try {
      const config = parseStoreTarget(store, testOAuth());
      const confirmed = config.kind === 's3' ? await confirmS3Certificate(config) : config;
      await withSyncHost(target.dir, (host) => host.probe(confirmed));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('sync:now', async (event, dir: unknown, ...extra: unknown[]) => {
    const target = syncTarget(event, dir);
    if (!target || extra.length) return { success: false, error: 'Not available here.' };
    const mirror = mirrorHosts.get(folderKey(target.dir))?.host;
    if (mirror) { const status = await mirror.pass(); return status.state === 'paused' || status.state === 'alarm' ? { success: false, error: status.reason } : { success: true }; }
    return syncAction((host) => host.pass())(event, dir);
  });
  ipcMain.handle('sync:approve', syncAction((host, token) => {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid approval.');
    return host.approve(token);
  }));
  ipcMain.handle('sync:clear-alarm', syncAction((host) => host.clearAlarm()));

  ipcMain.handle('sync:disable', async (event, dir: unknown) => {
    const target = syncTarget(event, dir);
    if (!target) return { success: false, error: 'Not available here.' };
    const key = folderKey(target.dir);
    const cloud = plainCloudConfigOf(target.dir);
    pendingSyncSetup.delete(key);
    const ok = saveSyncConfig(target.dir, null);
    reconcileSync();
    if (ok) await mirrorDrains.get(key);
    notifySyncChanged();
    if (!ok || !cloud) return { success: ok };
    try {
      const revoked = await disconnectPlainCloud({ userData: app.getPath('userData'), codec: secretCodec(), overrides: testOAuth() }, cloud);
      return { success: true, ...(revoked ? {} : { error: 'Disconnected here. Remove Neuron’s access in your provider account settings.' }) };
    } catch { return { success: true, error: 'Disconnected. The local sign-in could not be removed.' }; }
  });
}

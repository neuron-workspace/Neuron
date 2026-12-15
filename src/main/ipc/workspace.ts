// ==========================================================================
// IPC — repository: which folders are workspaces, opening and naming them,
// and new workspaces made from templates.
// ==========================================================================
import { app, dialog, ipcMain, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { folderKey, keyNames, listedWorkspaces, startupRecents, uniqueRecents, withName } from '../recentRepos';
import { copyTemplate, hasNotes, listTemplates, templatesRoot } from '../templates';
import {
  appWindows, entryOf, windowOf, repoOf, readSettings, writeSettings, safeSettingsKey, INSTALL_FOLDER_MESSAGE, isInstallWorkspace,
  refuseInstallWorkspace, repoInfo, demoRepoPath, isFolder, type AppWindow,
} from './context';
import { openSettingsOpener } from './window';
import { workspaceWritable } from './workspace-permission';
import { activityEnabled, recentActivity, setActivityEnabled } from './activity';

/** Repair saved workspace paths and keep the development demo discoverable. */
export function ensureDefaultRepo(): void {
  const settings = readSettings();
  const demo = demoRepoPath();
  const demoExists = isFolder(demo);

  // Folders that are not there stay listed (an unplugged drive comes back);
  // install-folder workspaces go, and two spellings of one folder become one.
  settings.repositories.recent = startupRecents(settings.repositories.recent, isInstallWorkspace);
  // Names saved under a spelling are kept under the folder's identity instead.
  if (settings.repositories.names) settings.repositories.names = keyNames(settings.repositories.names);

  if (settings.repositories.current && isInstallWorkspace(settings.repositories.current)) {
    settings.repositories.current = null;
  }

  // Only the checkout's demo is a writable workspace; packaged templates are copied.
  if (!app.isPackaged && demoExists && !settings.repositories.recent.some((p) => folderKey(p) === folderKey(demo))) {
    settings.repositories.recent = [...settings.repositories.recent, demo];
  }

  // A first run no longer silently adopts the bundled demo. It used to, which
  // meant the app opened writing into its own installation directory -- inside
  // Program Files for a packaged build, and inside the git checkout for a
  // developer, where every edit showed up as a change to the repository. The
  // workspace is the user's, so they choose where it lives; leaving `current`
  // unset is what makes the chooser appear.
  if (!settings.seededDemo) settings.seededDemo = true;

  writeSettings(settings);
}

/** Record a workspace as the one to reopen, and at the top of Recent. */
export function rememberRepo(dir: string): void {
  const settings = readSettings();
  settings.repositories.current = dir;
  settings.repositories.recent = [dir, ...uniqueRecents(settings.repositories.recent, dir)].slice(0, 8);
  writeSettings(settings);
}

function knownWorkspace(dir: string): boolean {
  const key = folderKey(dir);
  const { current, recent } = readSettings().repositories;
  if (current && folderKey(current) === key) return true;
  if (recent.some((repo) => folderKey(repo) === key)) return true;
  return [...appWindows.values()].some((entry) =>
    entry.kind === 'workspace' && !entry.window.isDestroyed() && entry.repo && folderKey(entry.repo) === key);
}

function seedWelcomeNote(dir: string): void {
  try {
    const entries = fs.readdirSync(dir).filter((f) => /\.(md|mdx)$/.test(f));
    if (entries.length > 0) return; // don't overwrite an existing workspace
    const welcome = `# Welcome to ${path.basename(dir)}\n\nThis is your Neuron workspace — just a folder of local \`.md\`/\`.mdx\` files.\n\nLink notes with [[Another note]] and group them into sections (folders).\n`;
    fs.writeFileSync(path.join(dir, 'welcome.mdx'), welcome, 'utf-8');
  } catch (err) {
    console.error('Failed to seed welcome note:', err);
  }
}

export function registerWorkspaceIpc({ openWorkspace, bindRepo }: {
  openWorkspace: (dir: string, from: AppWindow | null) => boolean;
  bindRepo: (entry: AppWindow, dir: string | null) => void;
}): void {
  ipcMain.handle('repository:activity', (event) => {
    const dir = entryOf(event)?.kind === 'settings' ? openSettingsOpener() : repoOf(event);
    if (!dir) return { enabled: false, entries: [] };
    const enabled = readSettings().activityWorkspaces;
    return { enabled: activityEnabled(enabled, folderKey(dir)), entries: recentActivity(dir) };
  });
  ipcMain.handle('repository:set-activity', (event, enabled: unknown) => {
    const dir = entryOf(event)?.kind === 'settings' ? openSettingsOpener() : repoOf(event);
    if (!dir || typeof enabled !== 'boolean') return { success: false };
    const settings = readSettings();
    settings.activityWorkspaces = setActivityEnabled(settings.activityWorkspaces, folderKey(dir), enabled);
    return { success: writeSettings(settings) };
  });

  ipcMain.handle('repository:writable', (event, relativeFile?: string) => {
    const dir = repoOf(event);
    return dir && (relativeFile === undefined || typeof relativeFile === 'string') ? workspaceWritable(dir, relativeFile) : false;
  });

  ipcMain.handle('repository:get-current', (event) => {
    const dir = repoOf(event);
    return dir ? repoInfo(dir) : null;
  });

  // The open workspace is not "recent": the switcher already shows it on its
  // button, and listing it again underneath was the name appearing twice.
  // Settings gets every folder once, with its opener marked. A folder that is
  // not there is still listed, marked missing, so a drive that is plugged back
  // in brings its workspace back.
  ipcMain.handle('repository:list-recent', (event) => {
    const entry = entryOf(event);
    if (!entry) return [];
    const recent = readSettings().repositories.recent.filter((p) => typeof p === 'string' && !isInstallWorkspace(p));
    const opener = entry.kind === 'settings' ? openSettingsOpener() : null;
    return listedWorkspaces(recent, entry.repo, opener)
      .map(({ dir, isOpener }) => ({ ...repoInfo(dir), missing: !isFolder(dir), isOpener }));
  });

  ipcMain.handle('repository:create', async (event) => {
    const parent = windowOf(event);
    if (!parent) return null;
    const result = await dialog.showOpenDialog(parent, {
      title: 'Create or choose a workspace folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const dir = result.filePaths[0];
    if (await refuseInstallWorkspace(dir, parent)) return null;
    seedWelcomeNote(dir);
    if (!openWorkspace(dir, entryOf(event))) return null;
    return repoInfo(dir);
  });

  ipcMain.handle('templates:list', (event) =>
    entryOf(event) ? listTemplates(templatesRoot(app.isPackaged, process.resourcesPath)) : []);

  /**
   * Copy a template into a folder the user picks, then open it. The bundled
   * template stays read-only; opening it directly put the app's installation
   * directory on the writing end of every edit.
   */
  ipcMain.handle('templates:create', async (event, templateId: string) => {
    const parent = windowOf(event);
    if (!parent) return null;
    if (typeof templateId !== 'string') return { error: 'Invalid template id.' };

    const templates = listTemplates(templatesRoot(app.isPackaged, process.resourcesPath));
    const template = templates.find((t) => t.id === templateId);
    if (!template) return { error: `No template called "${templateId}".` };

    const result = await dialog.showOpenDialog(parent, {
      title: `Where should the ${template.name} workspace go?`,
      buttonLabel: 'Create here',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const dir = result.filePaths[0];
    if (await refuseInstallWorkspace(dir, parent)) return null;
    // Refuse rather than merge. Copying a template over someone's existing notes
    // is not something they can undo from in here.
    if (hasNotes(dir)) {
      return { error: 'That folder already contains notes. Choose an empty folder, or open it directly instead.' };
    }

    try {
      copyTemplate(template.source, dir);
    } catch (err) {
      return { error: `Could not create the workspace: ${(err as Error).message}` };
    }

    if (!openWorkspace(dir, entryOf(event))) return null;
    return { repository: repoInfo(dir) };
  });

  ipcMain.handle('repository:open', async (event) => {
    const parent = windowOf(event);
    if (!parent) return null;
    const result = await dialog.showOpenDialog(parent, {
      title: 'Open a workspace folder',
      buttonLabel: 'Open workspace',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const dir = result.filePaths[0];
    if (await refuseInstallWorkspace(dir, parent)) return null;
    if (!openWorkspace(dir, entryOf(event))) return null;
    return repoInfo(dir);
  });

  ipcMain.handle('repository:switch', (event, dir: string) => {
    const entry = entryOf(event);
    if (typeof dir !== 'string' || !entry) return { success: false, error: 'Folder no longer exists.' };
    if (!knownWorkspace(dir)) return { success: false, error: 'Open that folder with Open workspace first.' };
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return { success: false, error: `Folder not found: “${repoInfo(dir).name}” may have been moved, renamed or deleted, or be on a drive that is not connected.` };
    }
    if (!openWorkspace(dir, entry)) return { success: false, error: INSTALL_FOLDER_MESSAGE };
    return { success: true, repository: repoInfo(dir) };
  });

  ipcMain.handle('repository:set-name', (_event, dir: string, name: string) => {
    if (!entryOf(_event)) return { success: false, error: 'Not available here.' };
    if (!safeSettingsKey(dir) || typeof name !== 'string') return { success: false, error: 'Invalid workspace name.' };
    const settings = readSettings();
    // Stored by folder identity, so every spelling of the folder shows the name.
    settings.repositories.names = withName(settings.repositories.names, dir, name);
    writeSettings(settings);
    const key = folderKey(dir);
    for (const entry of appWindows.values()) {
      if (entry.repo && folderKey(entry.repo) === key && !entry.window.isDestroyed()) {
        entry.window.webContents.send('repository:changed', repoInfo(entry.repo));
      }
    }
    return { success: true, repository: repoInfo(dir) };
  });

  ipcMain.handle('repository:remove', (event, dir: string) => {
    if (!entryOf(event)) return { success: false, error: 'Not available here.' };
    if (typeof dir !== 'string') return { success: false, error: 'Invalid workspace path.' };
    const settings = readSettings();
    const key = folderKey(dir);
    settings.repositories.recent = settings.repositories.recent.filter((p) => folderKey(p) !== key);
    for (const named of Object.keys(settings.repositories.names ?? {})) {
      if (folderKey(named) === key) delete settings.repositories.names![named];
    }
    if (settings.repositories.current && folderKey(settings.repositories.current) === key) settings.repositories.current = null;
    writeSettings(settings);
    const entry = entryOf(event);
    const wasActive = !!entry?.repo && folderKey(entry.repo) === key;
    for (const workspace of appWindows.values()) {
      if (workspace.kind === 'workspace' && workspace.repo && folderKey(workspace.repo) === key) bindRepo(workspace, null);
    }
    return { success: true, clearedActive: wasActive };
  });

  ipcMain.handle('repository:reveal', (_event, dir: string) => {
    if (!entryOf(_event) || typeof dir !== 'string') return { success: false };
    if (!knownWorkspace(dir) || !fs.existsSync(dir)) return { success: false };
    shell.showItemInFolder(dir);
    return { success: true };
  });
}

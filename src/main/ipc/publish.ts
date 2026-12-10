import { app, ipcMain } from 'electron';
import { folderKey } from '../recentRepos';
import { entryOf, isRecord, readSettings, usableRepo } from './context';
import { secretCodec } from './settings';
import { PublishService } from './publish/service';
import { notePathsOf, publishSelection } from './publish/selection';

let instance: PublishService | undefined;
const service = () => instance ??= new PublishService(app.getPath('userData'), secretCodec());
/** A workspace Settings may name: one the user has opened, in any spelling. */
const publishWorkspace = (dir: unknown): string | null => {
  if (typeof dir !== 'string' || !dir || dir.length > 32768) return null;
  const known = readSettings().repositories.recent.find(p => typeof p === 'string' && folderKey(p) === folderKey(dir));
  return known ?? null;
};
function publishKind(value: unknown): value is 'cloudflare' | 'netlify' | 'vercel' | 's3' {
  return typeof value === 'string' && ['cloudflare', 'netlify', 'vercel', 's3'].includes(value);
}
const failure = { success: false, error: 'Publish request failed or input was invalid.' };

// Everything here is for the Settings window, which runs no plugin code, except
// workspace:publish-select: a workspace window may only name notes to highlight.
export function registerPublishIpc(): void {
  ipcMain.handle('publish:targets', (event) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { return { success: true, targets: service().list() }; } catch { return failure; }
  });
  ipcMain.handle('publish:target-save', (event, target: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !isRecord(target)) return failure;
    try { service().save(target); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:target-delete', (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind)) return failure;
    try { service().remove(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:token-save', (event, kind: unknown, token: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind) || typeof token !== 'string' || !token || token.length > 16384) return failure;
    try { service().saveToken(kind, token); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:token-clear', (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind)) return failure;
    try { service().clearToken(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:test-connection', async (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind)) return failure;
    try { await service().test(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:preview', (event, dir: unknown, kind: unknown, noindex: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind) || typeof noindex !== 'boolean') return failure;
    try { const root = usableRepo(publishWorkspace(dir)); if (!root) return failure; return { success: true, preview: service().preview(root, kind, noindex) }; } catch { return failure; }
  });
  // Success is reported only once the publish log holds the deployment.
  ipcMain.handle('publish:publish', async (event, dir: unknown, kind: unknown, hash: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return failure;
    try { const root = usableRepo(publishWorkspace(dir)); if (!root) return failure; const published = await service().publish(root, kind, hash); return { success: true, url: published.url, ref: published.ref }; } catch { return failure; }
  });
  ipcMain.handle('publish:unpublish', async (event, dir: unknown, kind: unknown, ref: unknown) => {
    if (entryOf(event)?.kind !== 'settings' || !publishKind(kind) || typeof ref !== 'string' || !/^[a-f0-9]{32}$/.test(ref)) return failure;
    try { const root = publishWorkspace(dir); if (!root) return failure; await service().unpublish(root, kind, ref); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:deployments', (event, dir: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { const root = publishWorkspace(dir); if (!root) return failure; return { success: true, ...service().deployments(root) }; } catch { return failure; }
  });
  ipcMain.handle('publish:selection', (event) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    const selection = publishSelection.take();
    return { success: true, workspace: selection?.workspace ?? null, paths: selection?.paths ?? [] };
  });
  // The workspace is the sender's own, never an argument.
  ipcMain.handle('workspace:publish-select', (event, paths: unknown) => {
    const from = entryOf(event);
    if (from?.kind !== 'workspace' || !from.repo) return failure;
    const notes = notePathsOf(paths);
    if (!notes) return failure;
    publishSelection.set(from.repo, notes);
    return { success: true };
  });
}

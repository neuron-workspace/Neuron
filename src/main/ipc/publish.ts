import { app, ipcMain } from 'electron';
import { folderKey } from '../recentRepos';
import { entryOf, readSettings, usableRepo } from './context';
import { secretCodec } from './settings';
import { PublishService } from './publish/service';

let instance: PublishService | undefined;
const service = () => instance ??= new PublishService(app.getPath('userData'), secretCodec());
const workspace = (dir: unknown): string | null => {
  if (typeof dir !== 'string') return null;
  const known = readSettings().repositories.recent.find(p => typeof p === 'string' && folderKey(p) === folderKey(dir));
  return known ? usableRepo(known) : null;
};
const failure = { success: false, error: 'Publish request failed or input was invalid.' };

export function registerPublishIpc(): void {
  ipcMain.handle('publish:targets', (event) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { return { success: true, targets: service().list() }; } catch { return failure; }
  });
  ipcMain.handle('publish:target-save', (event, target: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { service().save(target); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:target-delete', (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { service().remove(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:token-save', (event, kind: unknown, token: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { service().saveToken(kind, token); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:token-clear', (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { service().clearToken(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:test-connection', async (event, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { await service().test(kind); return { success: true }; } catch { return failure; }
  });
  ipcMain.handle('publish:preview', (event, dir: unknown, kind: unknown, noindex: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { const root = workspace(dir); if (!root) return failure; return { success: true, preview: service().preview(root, kind, noindex) }; } catch { return failure; }
  });
  ipcMain.handle('publish:publish', async (event, dir: unknown, kind: unknown, hash: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { const root = workspace(dir); if (!root) return failure; const deployment = await service().publish(root, kind, hash); return { success: true, url: deployment.url }; } catch { return failure; }
  });
  ipcMain.handle('publish:unpublish', async (event, dir: unknown, kind: unknown) => {
    if (entryOf(event)?.kind !== 'settings') return failure;
    try { const root = workspace(dir); if (!root) return failure; await service().unpublish(root, kind); return { success: true }; } catch { return failure; }
  });
}

import { randomUUID } from 'node:crypto';
import { app, ipcMain, shell } from 'electron';
import { folderKey } from '../recentRepos';
import { connectPlainCloud, disconnectPlainCloud } from '../sync/plain-cloud-auth';
import { parsePlainCloudConnect, type PlainCloudConfig } from '../sync/plain-cloud-target';
import type { OAuthOverrides } from '../sync/store-setup';
import { type Sender } from './context';
import { secretCodec } from './settings';

const connecting = new Set<string>();
export const plainCloudConnecting = (dir: string) => connecting.has(folderKey(dir));

export function registerPlainCloudIpc(deps: {
  target: (event: Sender, dir: unknown) => { dir: string } | null;
  occupied: (dir: string) => boolean;
  save: (dir: string, config: PlainCloudConfig) => boolean;
  overrides: () => OAuthOverrides | undefined;
  label: () => string;
  changed: () => void;
}): void {
  ipcMain.handle('plain-cloud:connect', async (event, dir: unknown, raw: unknown, ...extra: unknown[]) => {
    const workspace = deps.target(event, dir);
    if (!workspace || extra.length) return { success: false, error: 'Not available here.' };
    const key = folderKey(workspace.dir);
    if (connecting.has(key) || deps.occupied(workspace.dir)) return { success: false, error: 'This workspace already has a sync setup.' };
    connecting.add(key);
    try {
      const { target, driveClientSecret } = parsePlainCloudConnect(raw);
      const overrides = deps.overrides();
      if (overrides?.apiOrigin) target.provider.apiOrigin = overrides.apiOrigin;
      if (overrides?.contentOrigin) target.provider.contentOrigin = overrides.contentOrigin;
      const auth = { userData: app.getPath('userData'), codec: secretCodec(), overrides };
      const connection = randomUUID();
      const folderId = await connectPlainCloud(auth, { connection, target }, (url) => shell.openExternal(url), driveClientSecret);
      try {
        if (!deps.target(event, dir) || deps.occupied(workspace.dir)) throw new Error('The workspace changed while signing in.');
        if (!deps.save(workspace.dir, { kind: 'plain-cloud', target, connection, folderId, label: deps.label() })) throw new Error('Could not save cloud folder settings.');
      } catch (error) {
        await disconnectPlainCloud(auth, { connection, target });
        throw error;
      }
      deps.changed();
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Could not connect the cloud folder.' };
    } finally { connecting.delete(key); }
  });
}

import type { SecretCodec } from '../secret-storage';
import { accessToken, revoke } from './oauth';
import { cloudFiles } from './plain-cloud-client';
import { GraphFiles } from './plain-graph';
import { DropboxFiles } from './plain-dropbox';
import { plainCloudProvider, plainCloudTokenKey, type PlainCloudConfig, type PlainCloudTarget } from './plain-cloud-target';
import { signIn, tokenStoreFor, type OAuthOverrides } from './store-setup';

export interface PlainCloudAuth {
  userData: string;
  codec: SecretCodec;
  overrides?: OAuthOverrides;
}

const authFor = (auth: PlainCloudAuth, connection: string, target: PlainCloudTarget) => ({
  provider: plainCloudProvider(target.provider, auth.overrides, target.driveWrite),
  store: tokenStoreFor(auth.userData, auth.codec, plainCloudTokenKey(connection), target.provider),
});

export function openPlainCloudClient(auth: PlainCloudAuth, { target, connection }: Pick<PlainCloudConfig, 'target' | 'connection'>) {
  const { provider, store } = authFor(auth, connection, target);
  return cloudFiles(target.provider, target.folder, accessToken(provider, store), { driveWrite: target.driveWrite });
}

export async function connectPlainCloud(auth: PlainCloudAuth, config: Pick<PlainCloudConfig, 'connection' | 'target'>, openExternal: (url: string) => Promise<void>, clientSecret?: string): Promise<string> {
  const { provider, store } = authFor(auth, config.connection, config.target);
  await signIn({ ...provider, clientSecret }, store, openExternal);
  const client = openPlainCloudClient(auth, config);
  try {
    const folderId = await client.open();
    if (client instanceof GraphFiles) await client.probe();
    else await client.propfind('');
    return folderId;
  } catch (error) {
    await disconnectPlainCloud(auth, config);
    throw error;
  } finally { client.close(); }
}

export async function disconnectPlainCloud(auth: PlainCloudAuth, config: Pick<PlainCloudConfig, 'target' | 'connection'>): Promise<boolean> {
  const { provider, store } = authFor(auth, config.connection, config.target);
  try {
    if (config.target.provider.kind === 'dropbox' && !auth.overrides?.revokeUrl) {
      const client = openPlainCloudClient(auth, config) as DropboxFiles;
      try { await client.revoke(); return true; } finally { client.close(); }
    }
    await revoke(provider, store);
    return !!provider.revokeUrl;
  } catch { return false; }
  finally { await store.delete(); }
}

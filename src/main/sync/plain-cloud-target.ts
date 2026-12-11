import { unsafePath } from './path-policy';
import { DROPBOX_CALLBACK, ONEDRIVE_CALLBACK } from '../../shared/plain-cloud';
import { parseOAuthTarget, providerFor, type OAuthOverrides } from './store-setup';
import type { OAuthStoreConfig } from './types';

export type PlainCloudTarget = { provider: OAuthStoreConfig; folder: string; driveWrite?: true };
export type PlainCloudConfig = { kind: 'plain-cloud'; target: PlainCloudTarget; connection: string; folderId: string; label: string };

export function parsePlainCloudTarget(raw: unknown, saved = false): PlainCloudTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Choose a cloud provider and folder.');
  const { provider, folder: value, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).some(key => !saved || key !== 'driveWrite') || typeof value !== 'string') throw new Error('Choose a cloud provider and folder.');
  const config = parseOAuthTarget(provider, saved);
  if (Object.hasOwn(extra, 'driveWrite') && (config.kind !== 'drive' || extra.driveWrite !== true)) throw new Error('Invalid Google Drive sync mode.');
  let folder = value.trim();
  if (config.kind === 'drive') {
    const url = /^https:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?)?folders\/([\w-]+)(?:[?#].*)?$/.exec(folder);
    folder = url?.[1] ?? folder;
    if (!/^[\w-]{10,160}$/.test(folder)) throw new Error('Enter the Google Drive folder link or folder ID.');
  } else {
    folder = folder.replace(/^\//, '').replace(/\/$/, '');
    if (!folder || unsafePath(folder)) throw new Error('Enter a folder path such as Shared/Project.');
  }
  return config.kind === 'drive' && (!saved || extra.driveWrite) ? { provider: config, folder, driveWrite: true } : { provider: config, folder };
}

export function parsePlainCloudConfig(raw: unknown): PlainCloudConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const config = raw as Partial<PlainCloudConfig>;
  if (config.kind !== 'plain-cloud' || typeof config.connection !== 'string' || !/^[a-f\d-]{36}$/.test(config.connection) ||
      typeof config.folderId !== 'string' || !config.folderId || config.folderId.length > 1024 ||
      typeof config.label !== 'string' || !config.label || config.label.length > 48) return null;
  try { return { ...config, target: parsePlainCloudTarget(config.target, true) } as PlainCloudConfig; } catch { return null; }
}

export function parsePlainCloudConnect(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Choose a cloud provider and folder.');
  const { driveClientSecret, ...input } = raw as Record<string, unknown>;
  const target = parsePlainCloudTarget(input);
  if (driveClientSecret === undefined) return { target };
  if (target.provider.kind !== 'drive' || typeof driveClientSecret !== 'string' || !/^[\w-]{1,256}$/.test(driveClientSecret)) {
    throw new Error('Enter the client secret for your Google Drive Desktop app.');
  }
  return { target, driveClientSecret };
}

export const plainCloudTokenKey = (connection: string) => `plain-cloud:${connection}`;

export function plainCloudProvider(config: OAuthStoreConfig, overrides?: OAuthOverrides, driveWrite = false) {
  const provider = providerFor(config, overrides);
  if (config.kind === 'graph') return { ...provider, scopes: ['Files.ReadWrite.All', 'offline_access'], loopbackPort: Number(new URL(ONEDRIVE_CALLBACK).port) };
  if (config.kind === 'drive') return { ...provider, scopes: [driveWrite ? 'https://www.googleapis.com/auth/drive' : 'https://www.googleapis.com/auth/drive.readonly'] };
  return { ...provider, loopbackPort: Number(new URL(DROPBOX_CALLBACK).port) };
}

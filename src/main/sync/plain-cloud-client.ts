import type { OAuthStoreConfig } from './types';
import { DropboxFiles } from './plain-dropbox';
import { DriveFiles } from './plain-drive';
import { GraphFiles } from './plain-graph';
import type { AccessToken, RestStoreOptions } from './rest-stores';

export type CloudEntry = { path: string; collection: boolean };
export type CloudFile = { bytes: Uint8Array; etag: string };
export type WriteCondition = { ifMatch: string } | { ifNoneMatch: '*' };

export interface CloudFiles {
  /** Provider identity of the selected folder, including its account or drive namespace. */
  open(): Promise<string>;
  propfind(dir: string): Promise<CloudEntry[]>;
  get(path: string, maxBytes: number): Promise<CloudFile | null>;
  close(): void;
}

export interface WritableCloudFiles extends CloudFiles {
  put(path: string, bytes: Uint8Array, condition: WriteCondition): Promise<boolean>;
  mkcol(path: string): Promise<void>;
}

export const MAX_ROWS = 20_000;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const strongTag = (tag: unknown): tag is string => typeof tag === 'string' && /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(tag) && tag.length <= 1024;
export const childOf = (dir: string, name: unknown): string => {
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\')) throw new Error('Invalid cloud file name.');
  return dir ? `${dir}/${name}` : name;
};
export const pageCursor = (cursor: unknown, seen: Set<string>): string => {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 8192 || seen.has(cursor) || seen.size >= MAX_ROWS) throw new Error('Invalid cloud listing cursor.');
  seen.add(cursor);
  return cursor;
};

export function cloudFiles(config: OAuthStoreConfig, folder: string, token: AccessToken, options: RestStoreOptions & { driveWrite?: true } = {}) {
  const opts = { ...options, apiOrigin: config.apiOrigin, contentOrigin: config.contentOrigin };
  if (config.kind === 'graph') return new GraphFiles(folder, token, opts);
  if (config.kind === 'dropbox') return new DropboxFiles(folder, token, opts);
  return new DriveFiles(folder, token, opts);
}

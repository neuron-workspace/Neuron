import { createHash } from 'node:crypto';
import { findCaseCollisions } from '../portable-path';
import { excluded, unsafePath } from './path-policy';
import type { WorkspaceFile } from './types';

export const MIRROR_MAX_FILE = 100 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
export const strongMirrorTag = (tag: unknown): tag is string => typeof tag === 'string' && tag.length <= 1024 && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export interface MirrorWorkspace {
  list(): Promise<WorkspaceFile[]>;
  read(path: string, maxBytes: number): Promise<Uint8Array | null>;
  /** False means the incoming content could not safely become the live file. */
  compareAndWrite(path: string, expected: string | null, bytes: Uint8Array, signal?: AbortSignal): Promise<boolean>;
}
export type MirrorState = Record<string, { hash: string; etag: string }>;
export interface MirrorClient {
  propfind(dir: string): Promise<Array<{ path: string; collection: boolean }>>;
  get(path: string, maxBytes: number): Promise<{ bytes: Uint8Array; etag: string | null } | null>;
  put?(path: string, bytes: Uint8Array, condition: { ifMatch: string } | { ifNoneMatch: '*' }): Promise<boolean>;
  mkcol?(path: string): Promise<void>;
}

const folders = (path: string) => path.split('/').slice(0, -1);
const standardPath = (path: string) => !!path && !unsafePath(path) && !path.split('/').some((part) => part.startsWith('.') || /^~\$|\.tmp$|~$/i.test(part) || /^(desktop\.ini|thumbs\.db)$/i.test(part));
const standardFile = (path: string) => !excluded({ path, size: 0, mtimeMs: 0 });

export function mirrorConflictPath(path: string, label: string, digest: string, incoming = false): string {
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot).slice(0, 16) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const who = label.normalize('NFC').replace(/[^\p{L}\p{N}_ -]/gu, '_').slice(0, 24) || 'device';
  // A retry on another day must still find the same copy.
  const key = hash(Buffer.from(path + ':' + digest)).slice(0, 16);
  const tail = ` (conflict, ${who}, ${incoming ? 'incoming ' : ''}${key})${extension}`;
  const copy = `${path.slice(0, slash + 1)}${Array.from(stem).slice(0, 24).join('')}${tail}`;
  return standardPath(copy) ? copy : `Recovered ${hash(Buffer.from(path)).slice(0, 12)}${tail}`;
}

/** Mirror ordinary files with the provider's compare-and-write operation. Omit put for a read-only import. */
export async function mirrorPlainFiles(client: MirrorClient, workspace: MirrorWorkspace, previous: MirrorState, label: string,
  options: { signal?: AbortSignal; check?: () => void; ignore?: (path: string) => unknown } = {}): Promise<MirrorState> {
  const check = () => { options.signal?.throwIfAborted(); options.check?.(); };
  const remote = new Map<string, boolean>();
  const dirs = [''];
  for (const dir of dirs) {
    check();
    for (const entry of await client.propfind(dir)) {
      if (entry.path === dir) continue;
      if (!entry.path.startsWith(dir ? `${dir}/` : '') || entry.path.slice(dir ? dir.length + 1 : 0).includes('/')) throw new Error('Invalid cloud directory listing.');
      if (!standardPath(entry.path)) continue;
      if (remote.has(entry.path)) throw new Error('Duplicate cloud path.');
      remote.set(entry.path, entry.collection);
      if (entry.collection) dirs.push(entry.path);
      if (remote.size > MAX_ENTRIES) throw new Error('Too many cloud entries.');
    }
  }
  const files = await workspace.list();
  if (files.length > MAX_ENTRIES) throw new Error('Too many local entries.');
  const local = new Set<string>();
  for (const file of files) if (standardPath(file.path) && !file.symlink && file.size <= MIRROR_MAX_FILE) local.add(file.path);
  const collision = findCaseCollisions([...local, ...remote.keys()])[0];
  if (collision) throw new Error(`Rename paths that differ only by case or Unicode spelling: ${collision.spellings.join(', ')}`);
  for (const path of local) {
    let dir = '';
    for (const name of folders(path)) {
      dir = dir ? `${dir}/${name}` : name;
      if (remote.get(dir) === false) throw new Error(`A file and a folder both use the path ${dir}.`);
    }
    if (remote.get(path) === true) throw new Error(`A file and a folder both use the path ${path}.`);
  }

  const ensureDirs = async (path: string) => {
    let dir = '';
    for (const name of folders(path)) {
      dir = dir ? `${dir}/${name}` : name;
      if (!remote.has(dir) && client.mkcol) {
        check();
        try { await client.mkcol(dir); }
        catch (error) { try { await client.propfind(dir); } catch { throw error; } }
        remote.set(dir, true);
      }
    }
  };
  const save = async (path: string, bytes: Uint8Array, digest: string, base?: { etag: string }) => {
    if (!client.put) return null;
    await ensureDirs(path);
    check();
    if (!await client.put(path, bytes, base ? { ifMatch: base.etag } : { ifNoneMatch: '*' })) return null;
    const fresh = await client.get(path, MIRROR_MAX_FILE);
    return fresh && strongMirrorTag(fresh.etag) && hash(fresh.bytes) === digest ? { hash: digest, etag: fresh.etag } : null;
  };
  const state: MirrorState = Object.create(null);
  for (const path of new Set([...local, ...[...remote].filter(([, directory]) => !directory).map(([name]) => name)])) {
    check();
    if (!standardFile(path) || options.ignore?.(path)) continue;
    const base = Object.hasOwn(previous, path) ? previous[path] : undefined;
    const bytes = local.has(path) ? await workspace.read(path, MIRROR_MAX_FILE) : null;
    const download = remote.get(path) === false ? await client.get(path, MIRROR_MAX_FILE) : null;
    if (download && !strongMirrorTag(download.etag)) throw new Error(`A strong file revision is required for ${path}.`);
    const localHash = bytes && hash(bytes);
    const fetched = download && { hash: hash(download.bytes), etag: download.etag! };
    if (base) state[path] = base;
    check();
    if (!download || !fetched) {
      if (bytes && localHash) {
        const saved = await save(path, bytes, localHash);
        if (saved) state[path] = saved;
      }
    } else if (localHash === fetched.hash) state[path] = fetched;
    else if (bytes && localHash && base?.hash === fetched.hash) {
      // Content is unchanged remotely. Use the freshly observed version for the CAS.
      const saved = await save(path, bytes, localHash, fetched);
      if (saved) state[path] = saved;
    } else {
      if (bytes && localHash && localHash !== base?.hash) {
        const copy = mirrorConflictPath(path, label, localHash);
        if (client.put) {
          await ensureDirs(copy);
          check();
          if (!await client.put(copy, bytes, { ifNoneMatch: '*' })) {
            const existing = await client.get(copy, MIRROR_MAX_FILE);
            if (!existing || hash(existing.bytes) !== localHash) throw new Error(`Cloud conflict copy already exists: ${copy}`);
          }
        }
        const existing = await workspace.read(copy, MIRROR_MAX_FILE);
        check();
        if (existing ? hash(existing) !== localHash : !await workspace.compareAndWrite(copy, null, bytes, options.signal)) throw new Error(`Local conflict copy already exists or changed: ${copy}`);
      }
      check();
      if (await workspace.compareAndWrite(path, localHash, download.bytes, options.signal)) state[path] = fetched;
    }
  }
  return state;
}

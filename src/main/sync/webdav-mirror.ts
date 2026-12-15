import { createHash } from 'node:crypto';
import { findCaseCollisions } from '../portable-path';
import { unsafePath } from './planner';
import { mirrorConflictPath, type MirrorState, type MirrorWorkspace } from './plain-mirror';
import type { WebDavClient } from './webdav-client';

const MAX_FILE = 100 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const strong = (etag: string | null): etag is string => !!etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag);

function ignored(p: string): boolean {
  return p.split('/').some(part => /^\.neuron$/i.test(part) || /^\.dropbox/i.test(part) || /^~\$|^\.~|\.tmp$|~$/i.test(part) || /^(desktop\.ini|thumbs\.db|\.ds_store)$/i.test(part));
}
function acceptable(p: string): boolean { return !!p && !ignored(p) && !unsafePath(p); }
/** Requires a server verified to enforce conditional PUT. Persist state only after success.
 * Deletions are intentionally not propagated: absent files are restored or retained. */
export async function mirrorWebDav(client: WebDavClient, workspace: MirrorWorkspace, previous: MirrorState, label: string,
  options: { signal?: AbortSignal; beforeTransfer?: () => Promise<void> } = {}): Promise<MirrorState> {
  const { signal } = options;
  const check = () => signal?.throwIfAborted();
  const remote = new Map<string, boolean>();
  const dirs = [''];
  for (let i = 0; i < dirs.length; i++) {
    check();
    if (i > 20000) throw new Error('Too many WebDAV directories');
    const dir = dirs[i];
    for (const entry of await client.propfind(dir)) {
      if (entry.path === dir) continue;
      if (!entry.path.startsWith(dir ? `${dir}/` : '') || entry.path.slice(dir ? dir.length + 1 : 0).includes('/')) throw new Error('Invalid WebDAV directory listing');
      if (!acceptable(entry.path)) continue;
      if (remote.has(entry.path)) throw new Error('Duplicate WebDAV path');
      remote.set(entry.path, entry.collection);
      if (entry.collection) dirs.push(entry.path);
      if (remote.size > 20000) throw new Error('Too many WebDAV entries');
    }
  }
  check();
  const local = new Set((await workspace.list()).filter(f => !f.symlink && f.size <= MAX_FILE && acceptable(f.path)).map(f => f.path));
  const collision = findCaseCollisions([...local, ...remote.keys()])[0];
  if (collision) throw new Error(`Rename paths that differ only by case or Unicode spelling: ${collision.spellings.join(', ')}`);
  check();
  await options.beforeTransfer?.();
  const state: MirrorState = Object.create(null);
  const ensureDirs = async (p: string) => {
    const parts = p.split('/'); parts.pop(); let dir = '';
    for (const part of parts) {
      dir = dir ? `${dir}/${part}` : part;
      if (remote.get(dir) === false) throw new Error('WebDAV path is not a directory');
      if (!remote.has(dir)) {
        check();
        try { await client.mkcol(dir); } catch (error) { try { await client.propfind(dir); } catch { throw error; } }
        remote.set(dir, true);
      }
    }
  };
  for (const p of new Set([...local, ...[...remote].filter(([, directory]) => !directory).map(([name]) => name)])) {
    check();
    const localBytes = local.has(p) ? await workspace.read(p, MAX_FILE) : null;
    const remoteFile = remote.get(p) === false ? await client.get(p, MAX_FILE) : null;
    if (remoteFile && !strong(remoteFile.etag)) throw new Error(`Strong WebDAV ETag required for ${p}`);
    const localHash = localBytes && hash(localBytes), remoteHash = remoteFile && hash(remoteFile.bytes);
    const base = Object.hasOwn(previous, p) ? previous[p] : undefined;
    if (!localBytes && !remoteFile) continue;
    if (base) state[p] = base;
    check();
    if (localBytes && !remoteFile) {
      await ensureDirs(p);
      check();
      if (!await client.put(p, localBytes, { ifNoneMatch: '*' })) continue;
      const fresh = await client.get(p, MAX_FILE);
      if (fresh && strong(fresh.etag) && hash(fresh.bytes) === localHash) state[p] = { hash: localHash!, etag: fresh.etag };
      continue;
    }
    if (!localBytes && remoteFile) {
      if (await workspace.compareAndWrite(p, null, remoteFile.bytes, signal)) state[p] = { hash: remoteHash!, etag: remoteFile.etag! };
      continue;
    }
    if (!localBytes || !remoteFile) continue;
    if (localHash === remoteHash) { state[p] = { hash: localHash!, etag: remoteFile.etag! }; continue; }
    if (base && remoteFile.etag === base.etag && remoteHash === base.hash) {
      if (await client.put(p, localBytes, { ifMatch: base.etag })) {
        const fresh = await client.get(p, MAX_FILE);
        if (fresh && strong(fresh.etag) && hash(fresh.bytes) === localHash) state[p] = { hash: localHash!, etag: fresh.etag };
      }
      continue;
    }
    if (base && localHash === base.hash) {
      if (await workspace.compareAndWrite(p, localHash, remoteFile.bytes, signal)) state[p] = { hash: remoteHash!, etag: remoteFile.etag! };
      continue;
    }
    const copy = mirrorConflictPath(p, label, localHash!);
    if (!acceptable(copy)) throw new Error(`Cannot create conflict copy for ${p}`);
    await ensureDirs(copy);
    check();
    if (!await client.put(copy, localBytes, { ifNoneMatch: '*' })) {
      const existing = await client.get(copy, MAX_FILE);
      if (!existing || hash(existing.bytes) !== localHash) throw new Error(`Conflict copy already exists: ${copy}`);
    }
    const existingLocal = await workspace.read(copy, MAX_FILE);
    check();
    if (existingLocal ? hash(existingLocal) !== localHash : !await workspace.compareAndWrite(copy, null, localBytes, signal)) throw new Error(`Conflict copy already exists or changed: ${copy}`);
    check();
    if (await workspace.compareAndWrite(p, localHash, remoteFile.bytes, signal)) state[p] = { hash: remoteHash!, etag: remoteFile.etag! };
  }
  return state;
}

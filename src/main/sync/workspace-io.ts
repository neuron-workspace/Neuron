// The main-process side of the engine's WorkspaceIO (D41: main is the only
// workspace writer). Every write and delete runs inside the same per-file save
// queue as notes:write. The encrypted engine uses the journal's required-capture paths (D42):
// a failed capture leaves the file alone and writes a conflict copy beside it;
// a delete goes to the OS trash after capture, never unlink. No electron import:
// main passes in the queue, the journal and shell.trashItem.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { realpathInside, resolveInside } from '../repoPath';
import { mkdirSafeSync, openSafe } from '../safe-fs';
import { saveKey, writeAtomically } from '../save-file';
import { folderKey } from '../recentRepos';
import { mirrorConflictPath, type MirrorWorkspace } from './plain-mirror';
import { ENTRY_LIMIT, walkWorkspace } from '../workspace-walk';
import type { WriteJournal } from '../journal';
import { SyncError, type WorkspaceFile, type WorkspaceIO } from './types';

export interface WorkspaceIODeps {
  root: string;
  journal: Pick<WriteJournal, 'writeUnattended' | 'deleteUnattended'>;
  queue: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  trash: (fullPath: string) => Promise<void>;
}

const toPosix = (p: string) => p.split(path.sep).join('/');

export function pinMirrorRoot(dir: string, key: string) {
  const changed = () => Object.assign(new Error('The workspace folder changed. Reopen the authorized workspace to resume sync.'), { hardStop: true });
  let root = dir, identity: fs.BigIntStats | undefined;
  try {
    root = fs.realpathSync.native(dir);
    if (folderKey(root, process.platform, name => name) === key) identity = fs.lstatSync(root, { bigint: true });
  } catch { /* A missing folder is reported by the next scheduled pass. */ }
  return { root, identity, check() {
    let current: fs.BigIntStats;
    try { current = fs.lstatSync(root, { bigint: true }); } catch { throw changed(); }
    if (!identity?.isDirectory() || !current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw changed();
  } };
}

type MirrorRoot = ReturnType<typeof pinMirrorRoot>;

export function createWorkspaceIO({ root, journal, queue, trash }: WorkspaceIODeps, mirror?: { pin?: MirrorRoot }): WorkspaceIO {
  const full = (relative: string): string => {
    const resolved = resolveInside(root, relative);
    if (!resolved || !realpathInside(root, resolved)) throw new SyncError('name', 'Path escapes the workspace');
    return resolved;
  };
  return {
    async list(): Promise<WorkspaceFile[]> {
      mirror?.pin?.check();
      // One past the limit, so the engine sees "too many" instead of a silent cut.
      const walk = await walkWorkspace(root, { limit: mirror ? ENTRY_LIMIT : ENTRY_LIMIT + 1 });
      mirror?.pin?.check();
      if (mirror && walk.truncated) throw new Error('Mirror sync supports at most 20,000 files and folders in a workspace.');
      const files: WorkspaceFile[] = [];
      for (let i = 0; i < walk.files.length; i += 32) {
        files.push(...await Promise.all(walk.files.slice(i, i + 32).map(async (file) => {
          let symlink = false;
          try { symlink = (await fs.promises.lstat(path.join(root, file))).isSymbolicLink(); } catch { /* listed by the walk; read decides */ }
          const info = walk.info[file];
          return { path: toPosix(file), size: info?.size ?? 0, mtimeMs: info?.modified ?? 0, ...(symlink ? { symlink } : {}) };
        })));
      }
      mirror?.pin?.check();
      return files;
    },
    async read(relative: string, maxBytes: number): Promise<Uint8Array | null> {
      mirror?.pin?.check();
      let handle: fs.promises.FileHandle;
      try { handle = await openSafe(root, full(relative), 'read', mirror?.pin?.identity); } catch (error) {
        mirror?.pin?.check();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      try {
        const { size } = await handle.stat();
        if (size > maxBytes) throw new SyncError('size', 'Workspace file exceeds its size limit');
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        // A file that changed while it was read is re-read on the next pass.
        if (offset !== size || (await handle.stat()).size !== size) throw new SyncError('wait', 'Workspace file changed while it was read');
        return bytes;
      } finally { await handle.close(); mirror?.pin?.check(); }
    },
    async write(relative: string, bytes: Uint8Array, deviceLabel: string) {
      const target = full(relative);
      return queue(saveKey(target), async () => {
        mkdirSafeSync(root, path.dirname(target));
        const result = await journal.writeUnattended(root, target, Buffer.from(bytes), deviceLabel);
        return { path: toPosix(path.relative(root, result.path)), conflict: result.conflict };
      });
    },
    async remove(relative: string) {
      const target = full(relative);
      return queue(saveKey(target), async () => ({ success: (await journal.deleteUnattended(root, target, trash)).success }));
    },
  };
}

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Node has no atomic compare-and-replace that retains the displaced file. */
export function createWebDavWorkspace(deps: WorkspaceIODeps, label: string, pin?: MirrorRoot): MirrorWorkspace {
  const root = pin?.root ?? deps.root;
  const io = createWorkspaceIO({ ...deps, root }, { pin });
  return {
    list: io.list,
    read: io.read,
    async compareAndWrite(relative, expected, bytes, signal) {
      const check = () => { signal?.throwIfAborted(); pin?.check(); };
      check();
      const target = resolveInside(root, relative);
      if (!target || !realpathInside(root, target)) throw new Error('Path escapes the workspace');
      return deps.queue(saveKey(target), async () => {
        check();
        const limit = 100 * 1024 * 1024;
        const current = await io.read(relative, limit);
        if ((current === null ? null : hash(current)) !== expected) return false;
        const incoming = expected === null ? null : hash(bytes);
        if (incoming !== null && incoming === expected) return true;
        const destinationPath = incoming === null ? relative : mirrorConflictPath(relative, label, incoming, true);
        const destination = path.join(root, destinationPath);
        const conflictAlreadySaved = async () => {
          if (incoming === null) return false;
          const existing = await io.read(destinationPath, limit);
          if (!existing) return false;
          if (hash(existing) !== incoming) throw new Error(`A local conflict copy already exists: ${destinationPath}`);
          return true;
        };
        if (await conflictAlreadySaved()) return false;
        check();
        mkdirSafeSync(root, path.dirname(destination), pin?.identity);
        try {
          await writeAtomically(destination, Buffer.from(bytes), path.join(path.dirname(destination), `.neuron-${randomUUID()}.tmp`),
            { root, createOnly: { check, rootIdentity: pin?.identity } });
        } catch (error) {
          pin?.check();
          const code = (error as NodeJS.ErrnoException).code;
          if (['ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM'].includes(code ?? '')) {
            throw new Error('The workspace filesystem could not publish a download without replacing a file.', { cause: error });
          }
          if (code !== 'EEXIST') throw error;
          await conflictAlreadySaved();
          return false;
        }
        return expected === null;
      });
    },
  };
}

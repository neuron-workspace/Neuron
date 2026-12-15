import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { resolveInside } from '../repoPath';
import { openSafe, unlinkSafeSync } from '../safe-fs';

export function isPermissionError(error: unknown): boolean {
  return ['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

/** Probe actual creation, since access(W_OK) is unreliable on Windows ACLs. */
export async function workspaceWritable(root: string, relativeFile?: string): Promise<boolean> {
  const file = relativeFile ? resolveInside(root, relativeFile) : null;
  if (relativeFile && !file) return false;
  if (file) {
    try { const handle = await openSafe(root, file, 'write'); await handle.close(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
  }
  const probe = path.join(file ? path.dirname(file) : root, `.neuron-write-probe-${randomBytes(12).toString('hex')}`);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openSafe(root, probe, 'create');
    await handle.close();
    handle = undefined;
    unlinkSafeSync(root, probe);
    return true;
  } catch {
    await handle?.close().catch(() => undefined);
    if (handle) { try { unlinkSafeSync(root, probe); } catch { /* best effort */ } }
    return false;
  }
}

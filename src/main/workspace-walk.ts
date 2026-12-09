import * as fs from 'fs';
import * as path from 'path';

import type { WorkspaceEntries } from '../shared/workspace-walk';
export type { WorkspaceEntries } from '../shared/workspace-walk';

export interface WalkFs {
  readdir(dir: string): Promise<string[]>;
  lstat(target: string): Promise<fs.Stats>;
  stat(target: string): Promise<fs.Stats>;
  realpath(target: string): Promise<string>;
}

const nodeFs: WalkFs = fs.promises;

export const ENTRY_LIMIT = 20_000;

/**
 * Every file and folder under `root`. Links are never followed into folders (a
 * loop or junction cannot make the walk endless or list outside the workspace);
 * a link to a file is listed as a file. An unreadable entry is counted and
 * skipped, not fatal. Iterative (no stack overflow); a folder's contents follow it.
 */
export async function walkWorkspace(root: string, options: { fs?: WalkFs; limit?: number } = {}): Promise<WorkspaceEntries> {
  const io = options.fs ?? nodeFs;
  const limit = options.limit ?? Infinity;
  const result: WorkspaceEntries = { files: [], folders: [], info: {}, skipped: 0, truncated: false };
  let realRoot = root;
  try { realRoot = await io.realpath(root); } catch { /* compare against the root as given */ }
  const relative = (full: string) => path.relative(root, full).replace(/\\/g, '/');
  const insideRoot = (full: string) => {
    const rel = path.relative(realRoot, full);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };
  const read = async (dir: string): Promise<string[] | null> => {
    try { return await io.readdir(dir); } catch { result.skipped++; return null; }
  };

  const rootItems = await read(root);
  if (!rootItems) return result;
  type Frame = { dir: string; items: string[]; index: number; batch: Array<fs.Stats | null | 'error'> };
  const stack: Frame[] = [{ dir: root, items: rootItems, index: 0, batch: [] }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.index >= top.items.length) { stack.pop(); continue; }
    if (!top.batch.length) {
      top.batch = await Promise.all(top.items.slice(top.index, top.index + 32).map(async (item) => {
        // Dot-entries (except the root `.neuron`) and sync-client temp files are noise.
        if ((item.startsWith('.') && !(top.dir === root && item === '.neuron')) || /^(?:~\$|desktop\.ini$)/i.test(item) || /\.tmp$/i.test(item)) return null;
        const full = path.join(top.dir, item);
        try {
          let stat = await io.lstat(full);
          if (stat.isSymbolicLink()) {
            const target = await io.realpath(full);
            if (!insideRoot(target)) return null;
            stat = await io.stat(target);
            if (!stat.isFile()) return null;
          }
          return stat;
        } catch { return 'error' as const; }
      }));
    }
    const item = top.items[top.index++];
    const stat = top.batch.shift();
    if (stat === 'error') { result.skipped++; continue; }
    if (!stat) continue;
    if (result.files.length + result.folders.length >= limit) { result.truncated = true; break; }
    const full = path.join(top.dir, item);
    const rel = relative(full);
    if (stat.isDirectory()) {
      result.folders.push(rel);
      const children = await read(full);
      if (children) stack.push({ dir: full, items: children, index: 0, batch: [] });
    } else if (stat.isFile()) {
      result.files.push(rel);
      result.info[rel] = { size: stat.size, modified: stat.mtimeMs };
    }
  }
  return result;
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import { hostname } from 'node:os';
import { mkdirSafeSync, openSafeSync, readSafeSync, renameSafeSync } from '../safe-fs';

export const ACTIVITY_LIMIT = 1024 * 1024;
export interface ActivityEntry { time: string; device: string; path: string }
export const activityEnabled = (value: unknown, key: string): boolean => Array.isArray(value) && value.includes(key);
export function setActivityEnabled(value: unknown, key: string, enabled: boolean): string[] {
  const current = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== key) : [];
  return enabled ? [...current, key] : current;
}
const activityFile = (root: string) => path.join(root, '.neuron', 'activity.jsonl');

/** Called after a successful save; a log failure must never change the save result. */
export function recordActivity(root: string, file: string): void {
  const relative = path.relative(root, file).split(path.sep).join('/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) || /^\.neuron\/activity\.jsonl(?:\.1)?$/i.test(relative)) return;
  const line = JSON.stringify({ time: new Date().toISOString(), device: hostname(), path: relative }) + '\n';
  if (Buffer.byteLength(line) > ACTIVITY_LIMIT) return;
  const target = activityFile(root);
  mkdirSafeSync(root, path.dirname(target));
  let fd: number;
  try { fd = openSafeSync(root, target, 'write'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    fd = openSafeSync(root, target, 'create');
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size + Buffer.byteLength(line) <= ACTIVITY_LIMIT) {
      fs.writeSync(fd, line, size, 'utf8');
      return;
    }
  } finally { fs.closeSync(fd); }
  renameSafeSync(root, target, target + '.1');
  fd = openSafeSync(root, target, 'create');
  try { fs.writeSync(fd, line, null, 'utf8'); } finally { fs.closeSync(fd); }
}

/** Untrusted log lines are parsed individually and displayed as text. */
export function recentActivity(root: string): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  for (const file of [activityFile(root) + '.1', activityFile(root)]) {
    let lines: string[];
    try { lines = readSafeSync(root, file, ACTIVITY_LIMIT).toString('utf8').split('\n'); } catch { continue; }
    for (const line of lines) {
      try {
        const value = JSON.parse(line);
        if (value && typeof value.time === 'string' && typeof value.device === 'string' && typeof value.path === 'string') entries.push({ time: value.time, device: value.device, path: value.path });
      } catch { /* Ignore incomplete or malformed lines. */ }
    }
  }
  return entries.slice(-20).reverse();
}

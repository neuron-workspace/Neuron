import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { resolveInside } from '../repoPath';
import { openSafeSync, readSafeSync, unlinkSafeSync } from '../safe-fs';
import { saveKey, writeAtomically } from '../save-file';
import { walkWorkspace, ENTRY_LIMIT } from '../workspace-walk';
import type { WriteJournal } from '../journal';

const LIMIT = 10 * 1024 * 1024;
const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Provider names are ambiguous; require the corresponding original to exist. */
export function providerOriginal(copy: string, names?: Set<string>): string | null {
  const ext = path.posix.extname(copy);
  if (ext.toLowerCase() !== '.md') return null;
  const stem = copy.slice(0, -ext.length);
  const named = stem.replace(/ \(\d+\)$| \([^/]+['\u2019]s conflicted copy [^/]+\)$/i, '');
  if (named !== stem) return named.split('/').pop() ? named + ext : null;
  // A computer name can contain hyphens; choose the longest existing original.
  for (let i = stem.lastIndexOf('-'); i > stem.lastIndexOf('/'); i = stem.lastIndexOf('-', i - 1)) {
    if (/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(stem.slice(i + 1)) && stem.slice(0, i).split('/').pop()) {
      const candidate = stem.slice(0, i) + ext;
      if (!names || names.has(candidate)) return candidate;
    }
  }
  return null;
}

export async function listProviderConflicts(root: string): Promise<string[]> {
  const files = (await walkWorkspace(root, { limit: ENTRY_LIMIT })).files;
  const names = new Set(files);
  return files.filter((file) => { const original = providerOriginal(file, names); return original !== null && names.has(original); });
}

export async function compareProviderConflict(root: string, copy: string) {
  if (!(await listProviderConflicts(root)).includes(copy)) throw new Error('Conflict copy or original is no longer available.');
  const names = new Set((await walkWorkspace(root, { limit: ENTRY_LIMIT })).files);
  const original = providerOriginal(copy, names)!;
  const mine = readSafeSync(root, resolveInside(root, original)!, LIMIT);
  const theirs = readSafeSync(root, resolveInside(root, copy)!, LIMIT);
  // Do not turn binary files into replacement-character text.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return { original, copy, mine: decoder.decode(mine), theirs: decoder.decode(theirs), mineHash: hash(mine), theirsHash: hash(theirs) };
}

type Choice = 'mine' | 'theirs' | 'both';
export async function resolveProviderConflict(root: string, copy: string, expectedOriginal: string, choice: Choice, mineHash: string, theirsHash: string,
  journal: Pick<WriteJournal, 'capturePreImage'>, queue: <T>(key: string, task: () => Promise<T>) => Promise<T>) {
  if (!['mine', 'theirs', 'both'].includes(choice) || !/^[a-f0-9]{64}$/.test(mineHash) || !/^[a-f0-9]{64}$/.test(theirsHash)) throw new Error('Invalid resolution.');
  const original = providerOriginal(copy, new Set((await walkWorkspace(root, { limit: ENTRY_LIMIT })).files));
  const mine = original && resolveInside(root, original), theirs = resolveInside(root, copy);
  if (original !== expectedOriginal || !mine || !theirs || mine === theirs) throw new Error('Invalid conflict path.');
  const keys = [saveKey(mine), saveKey(theirs)].sort();
  if (keys[0] === keys[1]) throw new Error('Invalid conflict path.');
  return queue(keys[0], () => queue(keys[1], async () => {
    const check = async () => {
      const files = (await walkWorkspace(root, { limit: ENTRY_LIMIT })).files;
      if (!files.includes(copy) || providerOriginal(copy, new Set(files)) !== expectedOriginal || hash(readSafeSync(root, mine, LIMIT)) !== mineHash || hash(readSafeSync(root, theirs, LIMIT)) !== theirsHash) throw new Error('Files changed since comparison. Compare them again.');
    };
    await check();
    const bytes = readSafeSync(root, theirs, LIMIT);
    // Capture all files that will be changed before starting either mutation.
    if (choice === 'theirs' && journal.capturePreImage(root, mine, 'overwrite', { required: true, coalesce: false, writer: 'provider-conflict' }).status !== 'captured') throw new Error('Could not journal the original.');
    if (journal.capturePreImage(root, theirs, 'delete', { required: true, coalesce: false, writer: 'provider-conflict' }).status !== 'captured') throw new Error('Could not journal the conflict copy.');
    await check();
    if (choice === 'theirs') {
      await writeAtomically(mine, bytes, `${mine}.${crypto.randomBytes(8).toString('hex')}.tmp`, { root, noInPlaceFallback: true, beforeReplace: async () => { await check(); } });
    } else if (choice === 'both') {
      const ext = path.extname(mine), base = mine.slice(0, -ext.length);
      let fd: number | undefined;
      for (let n = 1; n <= 1000; n++) {
        try { fd = openSafeSync(root, `${base} (kept copy ${n})${ext}`, 'create'); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      if (fd === undefined) throw new Error('No free name for the kept copy.');
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // nosemgrep: sync-fs-write -- fd from openSafeSync 'create' (exclusive, contained)
    }
    // Recheck the copy after the first mutation; never delete a newly changed version.
    if (hash(readSafeSync(root, theirs, LIMIT)) !== theirsHash) throw new Error('Conflict copy changed; it was kept.');
    unlinkSafeSync(root, theirs);
  }));
}

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import type { CaptureOptions, CaptureResult } from '../journal';
import { realpathInside, resolveInside } from '../repoPath';
import { mkdirSafeSync, readSafeSync, trashSafe } from '../safe-fs';
import { saveKey, writeAtomically } from '../save-file';
import { NOTE_READ_LIMIT } from '../../shared/file-limits';
import { ENTRY_LIMIT, walkWorkspace } from '../workspace-walk';
import {
  isConflictCopy,
  type ConflictComparison,
  type ConflictCopy,
  type ConflictDiffRow,
  type ConflictGroup,
} from '../../shared/sync-status';

export { isConflictCopy };

const sha256Hex = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

const CONFLICT_NAME_RE = /^(.*?)\s*\(conflict(?:\s*,\s*([^,)]+),\s*([^)]+)|[ ,]+([^)]+))\)(?:\s+\(\d+\))?(\.[^./\\]+)?$/;
const RECOVERED_STEM_RE = /^Recovered ([0-9a-f]{12})(?:-[0-9a-f]+)?$/i;

export interface ParsedConflictName {
  dir: string;
  stem: string;
  ext: string;
  label: string;
  detail: string;
  recoveredHash: string | null;
}

export function parseConflictCopy(copyPath: string): ParsedConflictName | null {
  const normalized = copyPath.replace(/\\/g, '/');
  if (!isConflictCopy(normalized)) return null;
  const slash = normalized.lastIndexOf('/');
  const dir = slash < 0 ? '' : normalized.slice(0, slash + 1);
  const name = normalized.slice(slash + 1);
  const match = CONFLICT_NAME_RE.exec(name);
  if (!match) return null;
  const stem = match[1].trimEnd();
  const label = (match[2] ?? '').trim();
  const detail = (match[3] ?? match[4] ?? '').trim();
  const ext = match[5] ?? '';
  const rec = RECOVERED_STEM_RE.exec(stem);
  return { dir, stem, ext, label, detail, recoveredHash: rec ? rec[1].toLowerCase() : null };
}

function sanitizePlannerStem(fileName: string): { stem: string; ext: string } {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot) : '';
  const rawStem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const stem = rawStem.normalize('NFC').replace(/[^\p{L}\p{N}_ -]/gu, '_');
  return { stem, ext };
}

/** Group every conflict copy on disk under its original file (or its Recovered hash group). */
export function groupConflicts(
  files: readonly string[],
  info: Record<string, { size: number; modified: number }> = {},
): ConflictGroup[] {
  const nonConflicts: string[] = [];
  const conflictPaths: string[] = [];
  for (const file of files) {
    if (isConflictCopy(file)) conflictPaths.push(file);
    else nonConflicts.push(file);
  }
  const fileSet = new Set(nonConflicts);
  const byHash12 = new Map<string, string>();
  const byDir = new Map<string, string[]>();
  for (const file of nonConflicts) {
    byHash12.set(sha256Hex(Buffer.from(file, 'utf-8')).slice(0, 12), file);
    const slash = file.lastIndexOf('/');
    const dir = slash < 0 ? '' : file.slice(0, slash + 1);
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }

  const groups = new Map<string, ConflictGroup>();
  for (const copyPath of conflictPaths) {
    const parsed = parseConflictCopy(copyPath);
    if (!parsed) continue;
    const exactCandidate = `${parsed.dir}${parsed.stem}${parsed.ext}`;
    let original: string | null = null;
    let originalExists = false;
    let recovered = false;

    if (fileSet.has(exactCandidate)) {
      original = exactCandidate;
      originalExists = true;
    } else if (parsed.recoveredHash) {
      recovered = true;
      const hashMatch = byHash12.get(parsed.recoveredHash);
      if (hashMatch) {
        original = hashMatch;
        originalExists = true;
      }
    } else {
      const dirFiles = byDir.get(parsed.dir) ?? [];
      const matches = dirFiles.filter((candidate) => {
        const name = candidate.slice(parsed.dir.length);
        const s = sanitizePlannerStem(name);
        if (s.ext.toLowerCase() !== parsed.ext.toLowerCase()) return false;
        // plain-mirror keeps the first 24 characters of the original stem, unsanitized.
        const raw = Array.from(name.slice(0, name.length - s.ext.length));
        return s.stem === parsed.stem || (raw.length > 24 && raw.slice(0, 24).join('').trimEnd() === parsed.stem);
      });
      if (matches.length === 1) {
        original = matches[0];
        originalExists = true;
      } else {
        original = exactCandidate;
      }
    }

    const key = original ?? `Recovered ${parsed.recoveredHash}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, original, originalExists, recovered, copies: [] };
      groups.set(key, group);
    }
    const meta = info[copyPath];
    const copy: ConflictCopy = {
      path: copyPath,
      label: parsed.label,
      detail: parsed.detail,
      size: meta?.size ?? 0,
      mtimeMs: meta?.modified ?? 0,
    };
    group.copies.push(copy);
  }

  const result = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  for (const g of result) g.copies.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}

/** Side-by-side line diff with common prefix/suffix trimming and bounded DP table. */
export function diffTextLines(leftText: string, rightText: string): ConflictDiffRow[] {
  const left = leftText === '' ? [] : leftText.split(/\r\n?|\n/);
  const right = rightText === '' ? [] : rightText.split(/\r\n?|\n/);

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) suffix++;

  const rows: ConflictDiffRow[] = [];
  for (let i = 0; i < prefix; i++) {
    rows.push({ kind: 'same', leftLine: i + 1, leftText: left[i], rightLine: i + 1, rightText: right[i] });
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);
  if (midLeft.length || midRight.length) {
    const ops: Array<{ op: 'same' | 'del' | 'add'; li?: number; ri?: number }> = [];
    if (midLeft.length * midRight.length <= 250_000) {
      const m = midLeft.length, n = midRight.length;
      const dp = new Int32Array((m + 1) * (n + 1));
      const stride = n + 1;
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          dp[i * stride + j] = midLeft[i] === midRight[j]
            ? 1 + dp[(i + 1) * stride + j + 1]
            : Math.max(dp[(i + 1) * stride + j], dp[i * stride + j + 1]);
        }
      }
      let i = 0, j = 0;
      while (i < m && j < n) {
        if (midLeft[i] === midRight[j]) {
          ops.push({ op: 'same', li: prefix + i, ri: prefix + j });
          i++; j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
          ops.push({ op: 'del', li: prefix + i });
          i++;
        } else {
          ops.push({ op: 'add', ri: prefix + j });
          j++;
        }
      }
      while (i < m) ops.push({ op: 'del', li: prefix + i++ });
      while (j < n) ops.push({ op: 'add', ri: prefix + j++ });
    } else {
      for (let i = 0; i < midLeft.length; i++) ops.push({ op: 'del', li: prefix + i });
      for (let j = 0; j < midRight.length; j++) ops.push({ op: 'add', ri: prefix + j });
    }

    for (let k = 0; k < ops.length;) {
      if (ops[k].op === 'same') {
        const li = ops[k].li!, ri = ops[k].ri!;
        rows.push({ kind: 'same', leftLine: li + 1, leftText: left[li], rightLine: ri + 1, rightText: right[ri] });
        k++;
        continue;
      }
      const dels: number[] = [];
      const adds: number[] = [];
      while (k < ops.length && ops[k].op !== 'same') {
        if (ops[k].op === 'del') dels.push(ops[k].li!);
        else adds.push(ops[k].ri!);
        k++;
      }
      const count = Math.max(dels.length, adds.length);
      for (let r = 0; r < count; r++) {
        const li = dels[r], ri = adds[r];
        const kind = li !== undefined && ri !== undefined ? 'changed' : li !== undefined ? 'removed' : 'added';
        rows.push({
          kind,
          leftLine: li !== undefined ? li + 1 : null,
          leftText: li !== undefined ? left[li] : '',
          rightLine: ri !== undefined ? ri + 1 : null,
          rightText: ri !== undefined ? right[ri] : '',
        });
      }
    }
  }

  for (let i = 0; i < suffix; i++) {
    const li = left.length - suffix + i;
    const ri = right.length - suffix + i;
    rows.push({ kind: 'same', leftLine: li + 1, leftText: left[li], rightLine: ri + 1, rightText: right[ri] });
  }
  return rows;
}

export async function listWorkspaceConflicts(root: string): Promise<ConflictGroup[]> {
  const walk = await walkWorkspace(root, { limit: ENTRY_LIMIT });
  return groupConflicts(walk.files, walk.info);
}

async function findListedConflict(root: string, copyPath: string): Promise<ConflictGroup> {
  const groups = await listWorkspaceConflicts(root);
  const group = groups.find((g) => g.copies.some((c) => c.path === copyPath));
  if (!group) throw new Error('Conflict copy is no longer available.');
  return group;
}

export async function compareWorkspaceConflict(root: string, copyPath: string): Promise<ConflictComparison> {
  const group = await findListedConflict(root, copyPath);
  const copyFull = resolveInside(root, copyPath);
  if (!copyFull || !realpathInside(root, copyFull)) throw new Error('Invalid conflict path.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const copyText = decoder.decode(readSafeSync(root, copyFull, NOTE_READ_LIMIT));
  let originalText = '';
  if (group.original && group.originalExists) {
    const origFull = resolveInside(root, group.original);
    if (!origFull || !realpathInside(root, origFull)) throw new Error('Invalid original path.');
    originalText = decoder.decode(readSafeSync(root, origFull, NOTE_READ_LIMIT));
  }
  return {
    original: group.original,
    originalExists: group.originalExists,
    copy: copyPath,
    originalText,
    copyText,
    rows: diffTextLines(originalText, copyText),
  };
}

export interface ConflictResolutionDeps {
  root: string;
  queue: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  capturePreImage: (workspaceRoot: string, filePath: string, operation: 'overwrite' | 'delete', options?: CaptureOptions) => CaptureResult;
  trash: (fullPath: string) => Promise<void>;
  logSave?: (repo: string, file: string) => void;
}

export async function keepConflictVersion(deps: ConflictResolutionDeps, copyPath: string): Promise<{ original: string; copy: string }> {
  const group = await findListedConflict(deps.root, copyPath);
  if (!group.original) throw new Error('This recovered copy has no safe original path in the workspace.');
  const copyFull = resolveInside(deps.root, copyPath);
  const origFull = resolveInside(deps.root, group.original);
  if (!copyFull || !origFull || copyFull === origFull || !realpathInside(deps.root, copyFull) || !realpathInside(deps.root, origFull)) {
    throw new Error('Invalid conflict path.');
  }
  const keys = [saveKey(origFull), saveKey(copyFull)].sort();
  if (keys[0] === keys[1]) throw new Error('Invalid conflict path.');

  await deps.queue(keys[0], () => deps.queue(keys[1], async () => {
    await findListedConflict(deps.root, copyPath);
    const bytes = readSafeSync(deps.root, copyFull, NOTE_READ_LIMIT);
    const capOrig = deps.capturePreImage(deps.root, origFull, 'overwrite', { coalesce: false });
    if (capOrig.status === 'rejected' || capOrig.status === 'failed') {
      throw new Error(capOrig.status === 'failed' ? capOrig.error : 'Could not journal the original file.');
    }
    mkdirSafeSync(deps.root, path.dirname(origFull));
    const tmp = `${origFull}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await writeAtomically(origFull, bytes, tmp, { root: deps.root, noInPlaceFallback: true });
    const capCopy = deps.capturePreImage(deps.root, copyFull, 'delete', { coalesce: false });
    if (capCopy.status === 'rejected') throw new Error('Could not journal the conflict copy.');
    await trashSafe(deps.root, copyFull, deps.trash);
    deps.logSave?.(deps.root, origFull);
  }));

  return { original: group.original, copy: copyPath };
}

export async function keepOriginalVersion(deps: ConflictResolutionDeps, copyPath: string): Promise<{ original: string | null; copy: string }> {
  const group = await findListedConflict(deps.root, copyPath);
  const copyFull = resolveInside(deps.root, copyPath);
  if (!copyFull || !realpathInside(deps.root, copyFull)) throw new Error('Invalid conflict path.');
  await deps.queue(saveKey(copyFull), async () => {
    await findListedConflict(deps.root, copyPath);
    const capCopy = deps.capturePreImage(deps.root, copyFull, 'delete', { coalesce: false });
    if (capCopy.status === 'rejected') throw new Error('Could not journal the conflict copy.');
    await trashSafe(deps.root, copyFull, deps.trash);
  });
  return { original: group.original, copy: copyPath };
}

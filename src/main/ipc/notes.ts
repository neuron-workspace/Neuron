// ==========================================================================
// IPC — notes and workspace files (operate against the sender's workspace,
// with traversal guard), version history, and renderer-reported errors.
// ==========================================================================
import { app, ipcMain, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'node:crypto';
import { resolveInside, realpathInside } from '../repoPath';
import { capturePreImage, listJournalEntries, restoreJournalEntry } from '../journal';
import { openSafe, mkdirSafeSync, unlinkSafeSync, renameSafe } from '../safe-fs';
import { fileKind, isListedFile, looksLikeText, needsSniff, SNIFF_BYTES } from '../../shared/file-kinds';
import { FILE_SCHEME } from '../file-protocol';
import { NOTE_READ_LIMIT, TOO_LARGE_TO_OPEN, TOO_LARGE_TO_SAVE } from '../../shared/file-limits';
import { createSaveQueue, isOutsideChange, SAVE_CONFLICT, saveConflict, saveKey, textHash, writeAtomically } from '../save-file';
import { ENTRY_LIMIT, walkWorkspace, type WorkspaceEntries } from '../workspace-walk';
import { moveRefusal, normalizeRelative, samePath, tableMetaMove } from '../workspace-rename';
import { isPermissionError } from './workspace-permission';
import { activityEnabled, recordActivity } from './activity';
import { folderKey } from '../recentRepos';
import { entryOf, repoOf, diagnostics, isRecord, readSettings, type Sender } from './context';

function logSave(repo: string, file: string): void {
  try {
    const enabled = readSettings().activityWorkspaces;
    if (activityEnabled(enabled, folderKey(repo))) recordActivity(repo, file);
  } catch (error) { console.error('Failed to record activity:', error); }
}

function resolveInRepo(event: Sender, relativePath: string): { repo: string; fullPath: string } | null {
  const repo = repoOf(event);
  if (!repo) return null;
  const fullPath = resolveInside(repo, relativePath);
  if (!fullPath || !realpathInside(repo, fullPath)) return null;
  return { repo, fullPath };
}

// `.neuron` is walked although other dot-folders are not: `.neuron/layout.json`
// is the one file in there a person would want to edit by hand, and the watcher
// already reports it.
async function walkRepoFiles(repo: string): Promise<string[]> {
  return (await walkWorkspace(repo)).files;
}

const SNIFF_FILE_LIMIT = 2000;
/** Text files over this open read-only, showing only this much. */
const TEXT_READ_LIMIT = 5 * 1024 * 1024;

/** Whether a file's first SNIFF_BYTES are UTF-8 text with no NUL byte. */
async function startsAsText(repo: string, fullPath: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openSafe(repo, fullPath);
    const sample = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(sample, 0, SNIFF_BYTES, 0);
    return looksLikeText(sample.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * What notes:read and notes:write may touch, by kind. Programs and scripts,
 * known binaries and media never go through them: media is served by
 * neuron-file:// and the rest is never opened. A name the kind table does not
 * know is allowed only while its content is text.
 */
const READ_WRITE_REFUSED = new Set(['blocked', 'image', 'video', 'audio']);
function textGuard(relativePath: string): 'refuse' | 'text' | 'unknown' | 'free' {
  const kind = fileKind(relativePath);
  if (READ_WRITE_REFUSED.has(kind)) return 'refuse';
  if (kind === 'other') return needsSniff(relativePath) ? 'unknown' : 'refuse';
  return kind === 'text' ? 'text' : 'free';
}

/** One save at a time per file, in call order; sync's workspace writes queue here too. */
export const saveQueue = createSaveQueue();
// Per window and file, the hash of the text that window last saved there: its
// own earlier save is never an outside change (see isOutsideChange).
const ownSaves = new Map<string, string>();
/** The file's text as notes:read gives it, or null when it is not there. */
async function diskText(repo: string, fullPath: string): Promise<string | null> {
  let handle: fs.promises.FileHandle;
  try { handle = await openSafe(repo, fullPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    // Past the read limit it is no version the renderer had.
    if ((await handle.stat()).size > NOTE_READ_LIMIT) throw saveConflict();
    return await handle.readFile('utf-8');
  } finally { await handle.close(); }
}

/**
 * Rename `fromFull` to `toFull`. A case-only rename goes through a temporary
 * name, which Windows and macOS need to change only the case. A rename held
 * for a moment (the watcher, an indexer) is retried, as a save's is.
 */
async function moveEntry(repo: string, fromFull: string, toFull: string, caseOnly: boolean): Promise<void> {
  const once = async (a: string, b: string) => {
    for (let attempt = 1; ; attempt++) {
      try { await renameSafe(repo, a, b); return; } catch (error) {
        if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
      }
    }
  };
  mkdirSafeSync(repo, path.dirname(toFull));
  if (!caseOnly) { await once(fromFull, toFull); return; }
  const between = `${fromFull}.${randomBytes(6).toString('hex')}.tmp`;
  await once(fromFull, between);
  await once(between, toFull);
}

export function registerNotesIpc(): void {
  ipcMain.handle('notes:list', async (_event) => {
    const repo = repoOf(_event);
    if (!repo) return [];
    try {
      return (await walkRepoFiles(repo)).filter(isListedFile);
    } catch (err) {
      console.error('Failed to list notes:', err);
    }
    return [];
  });

  // Everything in the workspace, for the file tree and the explorer. Separate
  // from notes:list because the renderer reads every listed note into memory.
  ipcMain.handle('workspace:entries', async (event): Promise<WorkspaceEntries> => {
    const repo = repoOf(event);
    if (!repo) return { files: [], folders: [], info: {}, skipped: 0, truncated: false, text: [] };
    const started = !app.isPackaged && process.env.NEURON_TIMING === '1' ? performance.now() : null;
    const listing = await walkWorkspace(repo, { limit: ENTRY_LIMIT });
    if (started !== null) console.log(`[timing] workspace walk: ${(performance.now() - started).toFixed(0)} ms (${listing.files.length} files)`);
    // A name the kind table does not know opens as text only if it starts as
    // text. Bounded: past the cap such files simply stay other files.
    const unknown = listing.files.filter((file) => fileKind(file) === 'other' && needsSniff(file)).slice(0, SNIFF_FILE_LIMIT);
    const text: string[] = [];
    for (let i = 0; i < unknown.length; i += 32) {
      const batch = unknown.slice(i, i + 32);
      const results = await Promise.all(batch.map((file) => startsAsText(repo, path.join(repo, file))));
      batch.forEach((file, index) => { if (results[index]) text.push(file); });
    }
    if (started !== null) console.log(`[timing] workspace listing and sniff: ${(performance.now() - started).toFixed(0)} ms`);
    return { ...listing, text };
  });

  // The base of this window's neuron-file:// URLs, for its preload. Only the
  // main frame of a workspace window gets it.
  ipcMain.on('workspace:file-base', (event) => {
    const entry = entryOf(event);
    event.returnValue = entry && entry.kind === 'workspace'
      ? `${FILE_SCHEME}://w/${event.sender.id}/${entry.fileToken}/`
      : null;
  });

  // Shows a workspace file in the system file manager. Never opens it: the
  // workspace may be someone else's and hold programs.
  ipcMain.handle('workspace:reveal', (event, relativePath: string) => {
    const resolved = resolveInRepo(event, relativePath);
    if (!resolved || !fs.existsSync(resolved.fullPath)) return { success: false };
    shell.showItemInFolder(resolved.fullPath);
    return { success: true };
  });

  ipcMain.handle('notes:read', async (_event, relativePath: string) => {
    const resolved = resolveInRepo(_event, relativePath);
    if (!resolved) return 'Error: No workspace is open.';
    const guard = textGuard(relativePath);
    if (guard === 'refuse') return 'Error: Neuron does not open this kind of file as text.';
    try {
      if (guard === 'text' || guard === 'unknown') {
        // At most TEXT_READ_LIMIT; the renderer opens a larger file read-only.
        const handle = await openSafe(resolved.repo, resolved.fullPath);
        try {
          const size = (await handle.stat()).size;
          const buffer = Buffer.alloc(Math.min(size, TEXT_READ_LIMIT));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const bytes = buffer.subarray(0, bytesRead);
          if (guard === 'unknown' && !looksLikeText(bytes.subarray(0, SNIFF_BYTES))) return 'Error: This file is not text.';
          return bytes.toString('utf-8');
        } finally {
          await handle.close();
        }
      }
      // Read whole, so never past NOTE_READ_LIMIT (a 500 MB CSV would exhaust
      // main): size is checked first and the file is not opened past it, with one
      // handle so both see the same file. Async: a workspace open reads every note
      // at once and sync reads hold the UI thread (5,000 notes on Windows: 33 s
      // sync, 7-8 s async).
      const note = await openSafe(resolved.repo, resolved.fullPath);
      try {
        if ((await note.stat()).size > NOTE_READ_LIMIT) return TOO_LARGE_TO_OPEN;
        return await note.readFile('utf-8');
      } finally {
        await note.close();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      // Missing files are an expected probe result (e.g. optional .neuron/layout.json);
      // only unexpected failures deserve a stack trace in the logs.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Failed to read note ${relativePath}:`, err);
      return `Error: Could not read note. ${message}`;
    }
  });

  ipcMain.handle('notes:write', async (_event, relativePath: string, content: string, base?: string) => {
    if (typeof content !== 'string') return { success: false, error: 'Invalid note content.' };
    // The hash of the version the edit was based on (contentHash in the
    // renderer). Without one, nothing is compared: a new file, a settings file.
    if (base !== undefined && (typeof base !== 'string' || !/^[0-9a-f]{64}$/.test(base))) return { success: false, error: 'Invalid save base.' };
    const resolved = resolveInRepo(_event, relativePath);
    if (!resolved) return { success: false, error: 'No workspace is open.' };
    const guard = textGuard(relativePath);
    if (guard === 'refuse') return { success: false, error: 'Neuron does not write this kind of file.' };
    // Nothing Neuron writes is read back past the limit, so nothing is written past it.
    if (content.length > NOTE_READ_LIMIT || Buffer.byteLength(content, 'utf-8') > NOTE_READ_LIMIT) return { success: false, error: TOO_LARGE_TO_SAVE };
    // In call order, one at a time per file: see createSaveQueue.
    return saveQueue(saveKey(resolved.fullPath), async () => {
      const tmp = `${resolved.fullPath}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
      const own = `${_event.sender.id}\n${saveKey(resolved.fullPath)}`;
      // Changed outside Neuron while this edit was on its way (queued, or being
      // written): refused, so the outside version is never lost without a word.
      // The renderer shows ExternalChangeBar. Checked before journalling and
      // again just before the file is replaced.
      const unchanged = base === undefined ? undefined : async () => {
        if (isOutsideChange(await diskText(resolved.repo, resolved.fullPath), base, ownSaves.get(own))) throw saveConflict();
      };
      try {
        const size = await fs.promises.stat(resolved.fullPath).then((stat) => stat.size, () => -1);
        if (guard === 'text' || guard === 'unknown') {
          // Never write back a file that was opened truncated, or one that is not text.
          if (size > TEXT_READ_LIMIT) return { success: false, error: 'This file is too large to edit in Neuron.' };
          if (guard === 'unknown' && size >= 0 && !(await startsAsText(resolved.repo, resolved.fullPath))) return { success: false, error: 'This file is not text.' };
        } else if (size > NOTE_READ_LIMIT) {
          // Never opened (notes:read refused it), so nothing here is a version of it.
          return { success: false, error: 'This file is too large to edit in Neuron (over 25 MB).' };
        }
        const dir = path.dirname(resolved.fullPath);
        mkdirSafeSync(resolved.repo, dir);
        await unchanged?.();
        capturePreImage(resolved.repo, resolved.fullPath, 'overwrite');
        await writeAtomically(resolved.fullPath, content, tmp, { root: resolved.repo, noInPlaceFallback: true, beforeReplace: unchanged });
        ownSaves.set(own, textHash(content));
        logSave(resolved.repo, resolved.fullPath);
        return { success: true };
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === SAVE_CONFLICT) return { success: false, conflict: true, error: 'This file changed outside Neuron.' };
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to write note ${relativePath}:`, err);
        return { success: false, error: message, permissionDenied: isPermissionError(err) };
      }
    });
  });

  ipcMain.handle('notes:delete', async (_event, relativePath: string) => {
    const resolved = resolveInRepo(_event, relativePath);
    if (!resolved) return { success: false, error: 'No workspace is open.' };
    try {
      const stat = fs.lstatSync(resolved.fullPath);
      if (stat.isDirectory()) return { success: false, error: 'Use the folder delete for folders.' };
      if (stat.isFile()) capturePreImage(resolved.repo, resolved.fullPath, 'delete');
      unlinkSafeSync(resolved.repo, resolved.fullPath);
      return { success: true };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { success: true };
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Failed to delete note ${relativePath}:`, err);
      return { success: false, error: message };
    }
  });

  // Rename or move a file or folder: every entry point (F2, the menus, Move to…,
  // dragging onto a folder) comes here. Both paths are guarded like every other
  // file handler, nothing is overwritten, a folder never goes into itself, and a
  // managed CSV's settings in .neuron/tables/ go with it. The renderer rewrites
  // links afterwards through notes:write-links.
  ipcMain.handle('workspace:rename', async (event, from: string, to: string) => {
    if (typeof from !== 'string' || typeof to !== 'string') return { success: false, error: 'Invalid path.' };
    const source = resolveInRepo(event, from);
    const target = resolveInRepo(event, to);
    if (!source || !target) return { success: false, error: 'That path is outside this workspace.' };
    const fromPath = normalizeRelative(from);
    const toPath = normalizeRelative(to);
    const ignoreCase = process.platform === 'win32' || process.platform === 'darwin';
    let stat: fs.Stats;
    try { stat = fs.lstatSync(source.fullPath); } catch { return { success: false, error: `“${fromPath}” is no longer there.` }; }
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) return { success: false, error: 'Neuron only renames files and folders.' };
    const folder = stat.isDirectory();
    const refusal = moveRefusal(fromPath, toPath, folder, ignoreCase);
    if (refusal) return { success: false, error: refusal };
    if (fromPath === toPath) return { success: true };
    if (!folder && (fileKind(fromPath) === 'blocked' || fileKind(toPath) === 'blocked')) return { success: false, error: 'Neuron doesn’t rename programs or scripts.' };
    const caseOnly = samePath(fromPath, toPath, ignoreCase);
    const name = toPath.slice(toPath.lastIndexOf('/') + 1);
    if (!caseOnly && fs.existsSync(target.fullPath)) return { success: false, error: `“${name}” already exists there. Choose another name.` };
    // After any save of this file still queued, so that save cannot land at the old name.
    return saveQueue(saveKey(source.fullPath), async () => {
      try {
        // Journalled as what left the old path, so version history can bring it
        // back there. A folder of more than 200 files is not: the move loses no
        // content, and it would push the rest of the history out.
        const files = folder ? (await walkWorkspace(source.fullPath, { limit: 201 })).files.map((file) => path.join(source.fullPath, file)) : [source.fullPath];
        if (files.length <= 200) for (const file of files) capturePreImage(source.repo, file, 'delete');
        await moveEntry(source.repo, source.fullPath, target.fullPath, caseOnly);
        const meta = tableMetaMove(fromPath, toPath, folder);
        const metaFrom = meta && resolveInRepo(event, meta.from);
        const metaTo = meta && resolveInRepo(event, meta.to);
        if (metaFrom && metaTo && fs.existsSync(metaFrom.fullPath) && (caseOnly || !fs.existsSync(metaTo.fullPath))) {
          await moveEntry(metaFrom.repo, metaFrom.fullPath, metaTo.fullPath, caseOnly).catch((error) => console.error(`Failed to move table settings for ${fromPath}:`, error));
        }
        return { success: true };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to rename ${fromPath} to ${toPath}:`, err);
        return { success: false, error: `Could not rename “${fromPath}”. ${message}` };
      }
    });
  });

  // Links rewritten after a rename, a move or a new duplicate name: each note
  // written whole, one save at a time per file like notes:write, and journalled
  // on its own (never folded into an edit made a moment ago), so version history
  // can undo exactly this. Notes only, and only ones that are there.
  ipcMain.handle('notes:write-links', async (event, edits: unknown) => {
    if (!Array.isArray(edits) || !edits.length || edits.length > 10_000) return { success: false, error: 'Invalid link changes.' };
    const repo = repoOf(event);
    if (!repo) return { success: false, error: 'No workspace is open.' };
    const checked: { fullPath: string; content: string }[] = [];
    for (const edit of edits as unknown[]) {
      const item = edit as { path?: unknown; content?: unknown } | null;
      if (!item || typeof item !== 'object' || typeof item.path !== 'string' || typeof item.content !== 'string') return { success: false, error: 'Invalid link changes.' };
      if (!/\.mdx?$/i.test(item.path)) return { success: false, error: 'Links are rewritten in notes only.' };
      if (Buffer.byteLength(item.content, 'utf-8') > NOTE_READ_LIMIT) return { success: false, error: TOO_LARGE_TO_SAVE };
      const resolved = resolveInRepo(event, item.path);
      if (!resolved) return { success: false, error: 'That path is outside this workspace.' };
      checked.push({ fullPath: resolved.fullPath, content: item.content });
    }
    let written = 0;
    for (const edit of checked) {
      const ok = await saveQueue(saveKey(edit.fullPath), async () => {
        if (!fs.existsSync(edit.fullPath)) return false;
        capturePreImage(repo, edit.fullPath, 'overwrite', { coalesce: false });
        await writeAtomically(edit.fullPath, edit.content, `${edit.fullPath}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`, { root: repo, noInPlaceFallback: true });
        ownSaves.set(`${event.sender.id}\n${saveKey(edit.fullPath)}`, textHash(edit.content));
        logSave(repo, edit.fullPath);
        return true;
      }).catch((error) => { console.error('Failed to rewrite links:', error); return false; });
      if (ok) written++;
    }
    return { success: written === checked.length, written };
  });

  // Version history. Reads the write journal captured on every overwrite/delete.
  // Main-process only and deliberately not reachable from a view: the journal holds
  // pre-images from across the whole workspace, so exposing it to a capability-scoped
  // view would hand it file contents outside its path policy (DECISIONS.md D20).
  ipcMain.handle('journal:list', (_event, relativePath?: string) => {
    const repo = repoOf(_event);
    if (!repo || (relativePath !== undefined && !resolveInRepo(_event, relativePath))) return [];
    const entries = listJournalEntries(repo);
    return relativePath ? entries.filter((e) => e.relativePath === relativePath) : entries;
  });

  ipcMain.handle('journal:restore', (_event, entryId: string) => {
    const repo = repoOf(_event);
    if (!repo) return { success: false, error: 'No workspace is open.' };
    if (typeof entryId !== 'string') return { success: false, error: 'Invalid journal entry.' };
    const result = restoreJournalEntry(repo, entryId);
    return result.success ? { success: true } : { success: false, error: result.error };
  });

  ipcMain.handle('notes:create-section', async (_event, relativePath: string) => {
    const resolved = resolveInRepo(_event, relativePath);
    if (!resolved) return { success: false, error: 'No workspace is open.' };
    try {
      fs.mkdirSync(resolved.fullPath, { recursive: true });
      return { success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Failed to create section ${relativePath}:`, err);
      return { success: false, error: message };
    }
  });

  ipcMain.handle('notes:get-dir', (event) => repoOf(event));

  // Renderer-reported errors join the same local diagnostic log.
  ipcMain.handle(
    'notes:log-error',
    async (_event, errorData: { phase: string; error_message: string; stack_trace: string; remediation_step: string }) => {
      if (!entryOf(_event)) return { success: false, error: 'Not available here.' };
      if (!isRecord(errorData) || !(['phase', 'error_message', 'stack_trace', 'remediation_step'] as const).every((key) => typeof errorData[key] === 'string')) {
        return { success: false, error: 'Invalid diagnostic data.' };
      }
      const success = await diagnostics.write({
        level: 'error',
        category: `renderer.${errorData.phase || 'unknown'}`,
        message: errorData.error_message,
        stack: errorData.stack_trace,
      });
      return success ? { success: true } : { success: false, error: 'Could not write diagnostic log' };
    },
  );
}

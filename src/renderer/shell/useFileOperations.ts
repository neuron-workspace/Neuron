import { useCallback, useRef, type MutableRefObject } from 'react';
import { nextUntitled } from '../features/editor/untitled';
import { NEW_FILE_KINDS, startingCompanions, startingContent } from '../features/workspace/new-file';
import { isCsvPath, tableMetaPath } from '../features/database/csv-table';
import { removeMissingAll, renameInGroups, type GroupsState } from '../features/editor/tabs';
import { aliasesOf, buildWikiIndex, linkName } from '../../shared/wikilinks';
import { linkNotice, movedPath, planLinkRewrites, type LinkRewritePlan } from '../features/editor/link-rewrite';
import { type SaveState } from '../features/editor/EditorGroup';
import { type RecentEntry } from '../features/workspace/workspace-explorer';
import { type SaveResult } from '.';
import { type SidebarMode } from './ActivityRail';
import { HTMX_VIEW_TEMPLATE, type EditorMode, type NoteData, type Setter } from './app-shared';

interface FileOperationsDeps {
  notes: string[];
  notesRef: MutableRefObject<string[]>;
  notesDataRef: MutableRefObject<NoteData[]>;
  setNotesData: Setter<NoteData[]>;
  movedAway: MutableRefObject<Map<string, number>>;
  loadNotes: () => Promise<void>;
  selectedNote: string | null;
  setEditor: Setter<GroupsState>;
  handleSelectNote: (note: string, options?: { keep?: boolean; group?: number }) => void;
  docsRef: MutableRefObject<Record<string, string>>;
  setDocs: Setter<Record<string, string>>;
  setSaveStates: Setter<Record<string, SaveState>>;
  onDisk: MutableRefObject<Map<string, string>>;
  writeDoc: (path: string, value: string) => Promise<SaveResult | null>;
  setEditorModes: Setter<Record<string, EditorMode>>;
  setSurfaceSourceMode: Setter<Record<string, boolean>>;
  createdFolders: string[];
  setCreatedFolders: Setter<string[]>;
  setRevealedFolder: Setter<string | null>;
  setExplorerFolder: Setter<string>;
  setExplorerRecents: Setter<RecentEntry[]>;
  setSidebarMode: Setter<SidebarMode>;
  setNotice: Setter<string | null>;
  setInfo: Setter<string | null>;
}

/** Creating, deleting and moving files and folders, with the links that follow them. */
export function useFileOperations(deps: FileOperationsDeps) {
  const { notes, notesRef, notesDataRef, setNotesData, movedAway, loadNotes, selectedNote, setEditor, handleSelectNote } = deps;
  const { docsRef, setDocs, setSaveStates, onDisk, writeDoc, setEditorModes, setSurfaceSourceMode } = deps;
  const { createdFolders, setCreatedFolders, setRevealedFolder, setExplorerFolder, setExplorerRecents, setSidebarMode, setNotice, setInfo } = deps;
  const creatingUntitled = useRef(false);
  const browserCounter = useRef(0);

  /**
   * Write the notes whose links a change rewrote, in one call that journals
   * each on its own, and say how many. Open copies take the new text first, so
   * the next keystroke in one does not save the old link back.
   */
  const applyLinkPlan = useCallback(async (plan: LinkRewritePlan, target: string) => {
    if (!plan.edits.length || !window.electronAPI) return;
    const changed = new Map(plan.edits.map((edit) => [edit.path, edit.content]));
    for (const [path, content] of changed) {
      onDisk.current.set(path, content);
      if (path in docsRef.current) docsRef.current = { ...docsRef.current, [path]: content };
    }
    setDocs((current) => {
      let next = current;
      for (const [path, content] of changed) if (path in next && next[path] !== content) next = { ...next, [path]: content };
      return next;
    });
    setNotesData((current) => current.map((note) => (changed.has(note.path) ? { ...note, content: changed.get(note.path)! } : note)));
    let result: { success: boolean; error?: string; written?: number };
    try { result = await window.electronAPI.writeLinks(plan.edits); } catch (error) { result = { success: false, error: String(error) }; }
    if (!result.success) setNotice(`Some links could not be updated. ${result.error ?? ''}`.trim());
    if (result.success || result.written) setInfo(linkNotice(plan.count, target));
  }, []);

  /** Links a new file would take from a note of the same name, rewritten so they stay (11D). */
  const planForNewFile = useCallback((path: string): LinkRewritePlan | null => {
    const files = notesRef.current;
    const name = linkName(path).toLowerCase();
    if (files.includes(path) || !files.some((file) => linkName(file).toLowerCase() === name)) return null;
    const aliases = aliasesOf(notesDataRef.current);
    return planLinkRewrites({ notes: notesDataRef.current, before: buildWikiIndex(files, aliases), after: buildWikiIndex([...files, path], aliases) });
  }, []);

  const createNote = useCallback(async (relativePath: string, content?: string, companions: { path: string; content: string }[] = []): Promise<boolean> => {
    if (!window.electronAPI) return false;
    try {
      const title = relativePath.split('/').pop()!.replace(/\.(md|mdx)$/, '');
      const body = content ?? '# ' + title + '\n\n';
      const plan = planForNewFile(relativePath);
      // First, so the file is what its companions describe from the moment it opens.
      for (const companion of companions) {
        const written = await window.electronAPI.writeNote(companion.path, companion.content);
        if (!written.success) { setNotice('Could not create “' + relativePath + '”. ' + (written.error ?? '')); return false; }
      }
      const result = await window.electronAPI.writeNote(relativePath, body);
      if (!result.success) { setNotice('Could not create “' + relativePath + '”. ' + (result.error ?? '')); return false; }
      if (plan) await applyLinkPlan(plan, plan.targets[0] ?? relativePath);
      await loadNotes();
      handleSelectNote(relativePath, { keep: true });
      setEditorModes(current => ({ ...current, [relativePath]: 'live' }));
      return true;
    } catch {
      setNotice('Could not create “' + relativePath + '”.');
      return false;
    }
  }, [loadNotes, handleSelectNote, planForNewFile, applyLinkPlan]);

  const createSectionFolder = useCallback(async (path: string): Promise<boolean> => {
    if (!window.electronAPI) return false;
    try {
      const result = await window.electronAPI.createSection(path);
      if (!result.success) { setNotice('Could not create folder “' + path + '”. ' + (result.error ?? '')); return false; }
      setCreatedFolders(current => current.includes(path) ? current : [...current, path]);
      await loadNotes();
      setRevealedFolder(path);
      return true;
    } catch {
      setNotice('Could not create folder “' + path + '”.');
      return false;
    }
  }, [loadNotes]);

  const handleDeleteNote = useCallback(async (note: string): Promise<boolean> => {
    if (!window.electronAPI) return false;
    const result = await window.electronAPI.deleteNote(note);
    if (!result.success) { setNotice(`Could not delete “${note}”. ${result.error ?? ''}`.trim()); return false; }
    // Left behind, the metadata would make a later CSV of the same name Neuron's
    // to write without ever asking.
    if (isCsvPath(note)) await window.electronAPI.deleteNote(tableMetaPath(note));
    setEditor((current) => removeMissingAll(current, (path) => path !== note));
    await loadNotes();
    return true;
  }, [loadNotes]);

  /**
   * Rename or move a file or folder (11E): F2, the menus, Move to… and a drop
   * on a folder all end here, and main's workspace:rename does the move. Open
   * tabs in every group follow it with their unsaved text, and links that
   * reached it (or that a new duplicate name would take) are rewritten.
   * Resolves to an error to show, or null.
   */
  const movePath = useCallback(async (from: string, to: string): Promise<string | null> => {
    if (!window.electronAPI || from === to) return null;
    const map = (path: string) => movedPath(path, from, to);
    const files = notesRef.current;
    const aliases = aliasesOf(notesDataRef.current);
    // Planned from the workspace as it is now, before anything moves.
    const plan = planLinkRewrites({
      notes: notesDataRef.current,
      before: buildWikiIndex(files, aliases),
      after: buildWikiIndex(files.map((path) => map(path) ?? path), aliases.map(([path, list]) => [map(path) ?? path, list] as [string, string[]])),
      move: map,
    });
    movedAway.current.set(from, Date.now());
    let result: { success: boolean; error?: string };
    try { result = await window.electronAPI.renamePath(from, to); } catch (error) { result = { success: false, error: String(error) }; }
    if (!result.success) { movedAway.current.delete(from); return result.error ?? `Could not rename “${from}”.`; }
    const remap = <T,>(record: Record<string, T>): Record<string, T> => {
      if (!Object.keys(record).some((path) => map(path))) return record;
      return Object.fromEntries(Object.entries(record).map(([path, value]) => [map(path) ?? path, value]));
    };
    const remapKeys = <T,>(store: Map<string, T>) => {
      for (const [path, value] of [...store]) { const next = map(path); if (next) { store.delete(path); store.set(next, value); } }
    };
    // Unsaved text goes with the tab: the copy here is the user's latest.
    const unsaved = Object.keys(docsRef.current).filter((path) => map(path) && docsRef.current[path] !== onDisk.current.get(path));
    docsRef.current = remap(docsRef.current);
    remapKeys(onDisk.current);
    setDocs(remap);
    setSaveStates(remap);
    setEditorModes(remap);
    setSurfaceSourceMode(remap);
    setEditor((current) => renameInGroups(current, map));
    setCreatedFolders((current) => current.map((path) => map(path) ?? path));
    setExplorerFolder((current) => (current ? map(current) ?? current : current));
    setExplorerRecents((current) => current.map((entry) => ({ ...entry, path: map(entry.path) ?? entry.path })));
    for (const path of unsaved) { const next = map(path)!; void writeDoc(next, docsRef.current[next]); }
    if (plan.edits.length) await applyLinkPlan(plan, plan.targets.length === 1 ? plan.targets[0] : to);
    await loadNotes();
    return null;
  }, [writeDoc, applyLinkPlan, loadNotes]);
  // A drop on a folder: the same move, keeping the name.
  const moveInto = useCallback((path: string, folder: string) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const to = (folder ? folder + '/' : '') + name;
    if (to === path) return;
    void movePath(path, to).then((error) => { if (error) setNotice(error); });
  }, [movePath]);

  const requestCreate = useCallback(async () => {
    if (creatingUntitled.current) return;
    creatingUntitled.current = true;
    try {
      const paths = await window.electronAPI.listNotes();
      await createNote(nextUntitled([...paths, ...createdFolders], ''), '# Untitled\n\n');
    } catch { setNotice('Could not create a note.'); }
    finally { creatingUntitled.current = false; }
  }, [createNote, createdFolders]);

  // A database or canvas starts with content its surface can open, in the
  // workspace root like New note, and is kept as a tab by createNote.
  const requestCreateKind = useCallback(async (kind: 'database' | 'canvas' | 'board' | 'table') => {
    if (creatingUntitled.current) return;
    creatingUntitled.current = true;
    try {
      const paths = await window.electronAPI.listNotes();
      const path = nextUntitled([...paths, ...createdFolders], '', 'Untitled', NEW_FILE_KINDS[kind].ext);
      await createNote(path, startingContent(kind), startingCompanions(kind, path));
    } catch { setNotice(`Could not create a ${kind}.`); }
    finally { creatingUntitled.current = false; }
  }, [createNote, createdFolders]);

  const requestCreateFolder = useCallback(async () => {
    if (creatingUntitled.current) return;
    creatingUntitled.current = true;
    try {
      const paths = await window.electronAPI.listNotes();
      await createSectionFolder(nextUntitled([...paths, ...createdFolders], '', 'Untitled folder', ''));
      setSidebarMode('files');
    } catch { setNotice('Could not create a folder.'); }
    finally { creatingUntitled.current = false; }
  }, [createSectionFolder, createdFolders]);

  // Create an .html view in the current note's folder.
  const createSurfaceFile = useCallback(async () => {
    const folder = selectedNote && selectedNote.includes('/') ? selectedNote.slice(0, selectedNote.lastIndexOf('/') + 1) : '';
    let name = 'View.html';
    let i = 2;
    while (notes.includes(`${folder}${name}`)) name = `View ${i++}.html`;
    await createNote(`${folder}${name}`, HTMX_VIEW_TEMPLATE);
  }, [selectedNote, notes, createNote]);

  // Open a website as a browser tab. The hash keeps each new tab a distinct key;
  // the in-view URL bar lets the user navigate anywhere from there.
  const openWebsite = useCallback(() => {
    const n = ++browserCounter.current;
    const url = `https://duckduckgo.com/#neuron-tab-${n}`;
    handleSelectNote(url, { keep: true });
  }, [handleSelectNote]);

  return {
    createNote, createSectionFolder, handleDeleteNote, movePath, moveInto,
    requestCreate, requestCreateKind, requestCreateFolder, createSurfaceFile, openWebsite,
  };
}

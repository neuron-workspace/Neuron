import { useCallback, useEffect, useRef, useState } from 'react';
import { keepEverywhere, type GroupsState } from '../features/editor/tabs';
import { type SaveState } from '../features/editor/EditorGroup';
import { TOO_LARGE_TO_OPEN } from '../../shared/file-limits';
import { decideExternalChange, sendSave } from '../lib/external-change';
import { type SaveResult } from '.';
import { isMediaPath, isUrl, SHELL_CONFIG, type NoteData, type Setter } from './app-shared';

interface DocumentsDeps {
  editor: GroupsState;
  selectedNote: string | null;
  setEditor: Setter<GroupsState>;
  setNotesData: Setter<NoteData[]>;
  setNotice: Setter<string | null>;
  offerShellConfig: (content: string) => void;
  permissionDenied: (path: string) => void;
  readOnly: boolean;
  workspacePath: string | undefined;
}

/** The text of every file a group shows, its one save path, and what to do when it changes on disk. */
export function useDocuments({ editor, selectedNote, setEditor, setNotesData, setNotice, offerShellConfig, permissionDenied, readOnly, workspacePath }: DocumentsDeps) {
  // The content of every file a group shows, keyed by path: one copy however
  // many groups show it, and one save state.
  const [docs, setDocs] = useState<Record<string, string>>({});
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const noteContent = selectedNote ? docs[selectedNote] ?? '' : '';
  const saveState: SaveState = selectedNote && !isUrl(selectedNote) ? saveStates[selectedNote] ?? 'idle' : 'idle';

  // Per file: the latest write's number, so only the last one reports, and
  // which files have one of our own writes in flight, which the watcher must
  // not answer by putting the disk copy back over the user's typing.
  const saveVersions = useRef(new Map<string, number>());
  const savingDocs = useRef(new Set<string>());
  // Per file, what the watcher may report back without anyone else having
  // touched the file: the text of each save still in flight, and the last
  // version known to be on disk (read, adopted or saved). And the files whose
  // last save failed, so their edit is not on disk either.
  const inFlight = useRef(new Map<string, string[]>());
  const onDisk = useRef(new Map<string, string>());
  const failedSaves = useRef(new Set<string>());
  const permissionFailures = useRef(new Set<string>());
  const workspaceRef = useRef(workspacePath);
  if (workspaceRef.current !== workspacePath) { workspaceRef.current = workspacePath; permissionFailures.current.clear(); }
  // Files that changed outside Neuron while an edit made here was not on disk.
  // Nothing is written for them until the user picks a version.
  const [conflicts, setConflicts] = useState<Record<string, true>>({});
  const conflictsRef = useRef(conflicts);
  const setConflict = useCallback((path: string, open: boolean) => {
    const next = { ...conflictsRef.current };
    if (open) next[path] = true; else delete next[path];
    conflictsRef.current = next;
    setConflicts(next);
  }, []);
  /**
   * An open file follows its file on disk, in every group showing it -- notes
   * and text files alike. It used to keep showing what it was opened with, so
   * an edit from a sync client, git or another editor stayed invisible, and the
   * next keystroke here wrote over it. With an edit here not yet on disk, our
   * own saves echoing back are ignored and anything else asks the user (see
   * decideExternalChange).
   */
  const followDisk = useCallback((path: string, content: string) => {
    if (!(path in docsRef.current)) return;
    const pending = savingDocs.current.has(path) || failedSaves.current.has(path) || !!conflictsRef.current[path];
    const ours = [docsRef.current[path], onDisk.current.get(path), ...(inFlight.current.get(path) ?? [])];
    const decision = decideExternalChange({ disk: content, pending, ours });
    if (decision === 'ask') { if (!conflictsRef.current[path]) setConflict(path, true); return; }
    onDisk.current.set(path, content);
    if (decision === 'ignore') return;
    // Checked again as it applies: a keystroke may have started a save since.
    setDocs(current => !(path in current) || current[path] === content || savingDocs.current.has(path) || conflictsRef.current[path] ? current : { ...current, [path]: content });
  }, [setConflict]);

  // Read each file a group shows, once however many show it, and forget the
  // ones no group shows any more. Keyed on the list, not the groups, so moving
  // tabs about reads nothing.
  const shownKey = [...new Set(editor.groups.map((group) => group.selected).filter((path): path is string => !!path && !isUrl(path)))].sort().join('\n');
  useEffect(() => {
    const shown = shownKey ? shownKey.split('\n') : [];
    const keep = <T,>(current: Record<string, T>) => {
      const kept = Object.fromEntries(Object.entries(current).filter(([path]) => shown.includes(path)));
      return Object.keys(kept).length === Object.keys(current).length ? current : kept;
    };
    setDocs(keep);
    setSaveStates(keep);
    // A file no group shows has no edit pending here any more.
    for (const path of Object.keys(conflictsRef.current)) if (!shown.includes(path)) setConflict(path, false);
    for (const path of failedSaves.current) if (!shown.includes(path)) failedSaves.current.delete(path);
    for (const path of permissionFailures.current) if (!shown.includes(path)) permissionFailures.current.delete(path);
    for (const path of onDisk.current.keys()) if (!shown.includes(path)) onDisk.current.delete(path);
    let cancelled = false;
    for (const path of shown) {
      if (path in docsRef.current) continue;
      const adopt = (content: string) => {
        if (!onDisk.current.has(path)) onDisk.current.set(path, content);
        setDocs((current) => (path in current ? current : { ...current, [path]: content }));
        setSaveStates((current) => (current[path] === 'saved' ? current : { ...current, [path]: 'saved' }));
      };
      // Media streams from neuron-file://; its bytes never come through here.
      if (isMediaPath(path)) { adopt(''); continue; }
      if (!window.electronAPI) continue;
      window.electronAPI.readNote(path).then((content) => { if (!cancelled) adopt(content); })
        .catch(() => { if (!cancelled) setNotice(`Could not open “${path}”.`); });
    }
    return () => { cancelled = true; };
  }, [shownKey]);

  // The one save path for every file a group shows, however many show it: the
  // new text reaches every group at once, and only the latest write reports:
  // the others, and one held back by an outside change, resolve to null.
  const writeDoc = useCallback(async (path: string, value: string): Promise<SaveResult | null> => {
    // Kept in the same update as the change itself, so a preview never holds
    // an unsaved edit and the next single click cannot replace a tab mid-save.
    setEditor((current) => keepEverywhere(current, path));
    setDocs((current) => (current[path] === value ? current : { ...current, [path]: value }));
    docsRef.current = { ...docsRef.current, [path]: value };
    if (!window.electronAPI) return null;
    setNotesData((previous) => previous.map((note) => (note.path === path ? { ...note, content: value } : note)));
    // Changed outside Neuron while this edit was pending: nothing is written
    // until the user picks a version.
    if (conflictsRef.current[path]) return null;
    const savingWorkspace = workspacePath;
    const version = (saveVersions.current.get(path) ?? 0) + 1;
    saveVersions.current.set(path, version);
    setSaveStates((current) => (current[path] === 'saving' ? current : { ...current, [path]: 'saving' }));
    savingDocs.current.add(path);
    inFlight.current.set(path, [...(inFlight.current.get(path) ?? []), value]);
    let result: { success: boolean; error?: string; conflict?: boolean; permissionDenied?: boolean };
    // Based on the version last known to be on disk: main refuses the save if
    // the file has since changed outside Neuron.
    const base = onDisk.current.get(path);
    try { result = await sendSave(path, base, (hash) => window.electronAPI.writeNote(path, value, hash)); } catch (error) { result = { success: false, error: String(error) }; }
    if (result.permissionDenied && savingWorkspace === workspaceRef.current) { permissionFailures.current.add(path); permissionDenied(path); }
    if (version !== saveVersions.current.get(path)) return null;
    savingDocs.current.delete(path);
    // Saves of one file land in order (main queues them), so after the latest
    // only its text is on disk -- or, if it failed, what was there before.
    inFlight.current.delete(path);
    if (result.conflict) {
      // Not written: the user picks a version (ExternalChangeBar).
      setConflict(path, true);
      setSaveStates((current) => (path in current && current[path] !== 'error' ? { ...current, [path]: 'error' } : current));
      return null;
    }
    if (result.success) { onDisk.current.set(path, value); failedSaves.current.delete(path); permissionFailures.current.delete(path); } else failedSaves.current.add(path);
    const nextState: SaveState = result.success ? 'saved' : 'error';
    setSaveStates((current) => (path in current && current[path] !== nextState ? { ...current, [path]: nextState } : current));
    if (result.success && path === SHELL_CONFIG) offerShellConfig(value);
    if (!result.success) setNotice(`Changes to “${path}” could not be saved.`);
    return result;
  }, [offerShellConfig, setConflict, permissionDenied, workspacePath]);

  // Retry retained edits once permission returns; normal conflict checks still apply.
  const wasReadOnly = useRef(readOnly);
  useEffect(() => {
    const recovered = wasReadOnly.current && !readOnly;
    wasReadOnly.current = readOnly;
    if (recovered) for (const path of permissionFailures.current) {
      const content = docsRef.current[path];
      if (content !== undefined) void writeDoc(path, content);
    }
  }, [readOnly, writeDoc]);

  // The two ways out of a conflict (ExternalChangeBar). Keeping mine is based
  // on the file as it is now, so main writes it over the outside version.
  const keepMyVersion = useCallback(async (path: string) => {
    const disk = await window.electronAPI.readNote(path);
    if (!disk.startsWith('Error:')) onDisk.current.set(path, disk);
    setConflict(path, false);
    const mine = docsRef.current[path];
    if (mine !== undefined) void writeDoc(path, mine);
  }, [setConflict, writeDoc]);
  const takeDiskVersion = useCallback(async (path: string) => {
    const content = await window.electronAPI.readNote(path);
    if (content.startsWith('Error:') && content !== TOO_LARGE_TO_OPEN) { setNotice(`Could not read “${path}”.`); return; }
    setConflict(path, false);
    failedSaves.current.delete(path);
    permissionFailures.current.delete(path);
    inFlight.current.delete(path);
    onDisk.current.set(path, content);
    // A save still in flight from before can no longer report over this.
    saveVersions.current.set(path, (saveVersions.current.get(path) ?? 0) + 1);
    savingDocs.current.delete(path);
    docsRef.current = { ...docsRef.current, [path]: content };
    setDocs((current) => (path in current ? { ...current, [path]: content } : current));
    setSaveStates((current) => (path in current ? { ...current, [path]: 'saved' } : current));
    if (content !== TOO_LARGE_TO_OPEN) setNotesData((previous) => previous.map((note) => (note.path === path ? { ...note, content } : note)));
  }, [setConflict]);

  return {
    docs, docsRef, setDocs, saveStates, setSaveStates, noteContent, saveState, onDisk, conflicts,
    followDisk, writeDoc, keepMyVersion, takeDiskVersion,
  };
}

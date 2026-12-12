import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { addRecent, pruneRecents, recentsKey, resolveRecents, type RecentEntry } from '../features/workspace/workspace-explorer';
import type { RepositoryInfo, WorkspaceEntries } from '../electron.d';
import { notInConfig, opensAsFile, type Setter } from './app-shared';

/** The workspace explorer's folder, recents and the empty folders made here, kept per workspace. */
export function useExplorerState({ repository, setNotice }: { repository: RepositoryInfo | null; setNotice: Setter<string | null> }) {
  const [explorerFolder, setExplorerFolder] = useState('');
  // listNotes returns files only; retain newly created empty directories per workspace.
  const [createdFolders, setCreatedFolders] = useState<string[]>([]);
  const foldersLoadedFor = useRef<string | null>(null);
  const [revealedFolder, setRevealedFolder] = useState<string | null>(null);
  const [explorerRecents, setExplorerRecents] = useState<RecentEntry[]>([]);

  // Recents are per workspace and per machine, so they live in the settings
  // bridge beside `layout` rather than in a file inside the workspace that
  // would sync someone's browsing history to every other machine.
  useEffect(() => {
    setExplorerFolder('');
    setRevealedFolder(null);
    if (!repository) { setExplorerRecents([]); return; }
    let cancelled = false;
    void window.electronAPI?.settings.get<unknown>(recentsKey(repository.path)).then((stored) => {
      if (!cancelled) setExplorerRecents(resolveRecents(stored));
    });
    return () => { cancelled = true; };
  }, [repository]);

  useEffect(() => {
    if (!repository) return;
    void window.electronAPI?.settings.set(recentsKey(repository.path), explorerRecents);
  }, [repository, explorerRecents]);

  const navigateExplorer = useCallback((folder: string) => {
    setExplorerFolder(folder);
    if (folder) setExplorerRecents((current) => addRecent(current, { path: folder, kind: 'folder' }));
  }, []);

  useEffect(() => {
    foldersLoadedFor.current = null;
    setCreatedFolders([]);
    if (!repository) return;
    let cancelled = false;
    void window.electronAPI.settings.get<unknown>('explorer.folders:' + repository.path).then(stored => {
      if (cancelled) return;
      const folders = Array.isArray(stored) ? stored.filter((path): path is string => typeof path === 'string' && !!path) : [];
      foldersLoadedFor.current = repository.path;
      setCreatedFolders(current => [...new Set([...folders, ...current])]);
    }).catch(() => { if (!cancelled) setNotice('Could not load saved empty folders.'); });
    return () => { cancelled = true; };
  }, [repository]);

  useEffect(() => {
    if (!repository || foldersLoadedFor.current !== repository.path) return;
    void window.electronAPI.settings.set('explorer.folders:' + repository.path, createdFolders)
      .catch(() => setNotice('Could not remember empty folders.'));
  }, [repository, createdFolders]);

  const clearExplorerRecents = useCallback(() => setExplorerRecents([]), []);

  return {
    explorerFolder, setExplorerFolder, createdFolders, setCreatedFolders, revealedFolder, setRevealedFolder,
    explorerRecents, setExplorerRecents, navigateExplorer, clearExplorerRecents,
  };
}

interface ExplorerListsDeps {
  notes: string[];
  entries: WorkspaceEntries | null;
  createdFolders: string[];
  setExplorerRecents: Setter<RecentEntry[]>;
  setNotice: Setter<string | null>;
}

/** The file lists the tree and the explorer show, from the notes and the listing. */
export function useExplorerLists({ notes, entries, createdFolders, setExplorerRecents, setNotice }: ExplorerListsDeps) {
  // The file list, minus the workspace's own configuration. From `notes`, not
  // `notesData`: that carries every body (explorer needs names) and only
  // text-readable files, which would hide binaries such as a .png.
  // `.neuron/` is excluded here only: the sidebar tree still shows it (hand
  // editing layout.json), but the explorer is the landing view and a row the
  // app rewrites as you use it would churn ahead of your notes.
  const explorerPaths = useMemo(
    () => notes.filter((path) => !path.startsWith('.neuron/')),
    [notes],
  );

  // Files Neuron does not open, and every folder on disk. Shown beside the
  // notes so a folder of PDFs or images does not look empty, but never read.
  // Images, video, audio and text open in surfaces of their own; programs,
  // scripts and binaries stay other files.
  const noteSet = useMemo(() => new Set(notes), [notes]);
  const textFiles = useMemo(() => new Set(entries?.text ?? []), [entries]);
  const { openFiles, otherFiles } = useMemo(() => {
    const open: string[] = [];
    const other: string[] = [];
    for (const path of entries?.files ?? []) {
      if (noteSet.has(path)) continue;
      (opensAsFile(path, textFiles) ? open : other).push(path);
    }
    return { openFiles: open, otherFiles: other };
  }, [entries, noteSet, textFiles]);
  const treeFolders = useMemo(
    () => [...new Set([...createdFolders, ...(entries?.folders ?? [])])],
    [createdFolders, entries],
  );
  const explorerOther = useMemo(() => otherFiles.filter(notInConfig), [otherFiles]);
  const explorerFiles = useMemo(() => [...explorerPaths, ...openFiles.filter(notInConfig)], [explorerPaths, openFiles]);
  const explorerAllPaths = useMemo(() => [...explorerFiles, ...explorerOther], [explorerFiles, explorerOther]);
  const explorerFolders = useMemo(() => treeFolders.filter(notInConfig), [treeFolders]);

  // Paths move and vanish outside the app. Prune against the current listing so
  // a stale entry disappears quietly instead of offering a link that opens
  // nothing -- and compare before setting, or this loops forever.
  useEffect(() => {
    setExplorerRecents((current) => {
      const pruned = pruneRecents(current, explorerAllPaths);
      return pruned.length === current.length ? current : pruned;
    });
  }, [notes, entries]);

  const revealFile = useCallback((path: string) => {
    void window.electronAPI?.revealInFolder(path).then((result) => {
      if (!result.success) setNotice(`Could not show “${path}” in its folder.`);
    });
  }, []);

  return { noteSet, textFiles, openFiles, otherFiles, treeFolders, explorerOther, explorerFiles, explorerFolders, revealFile };
}

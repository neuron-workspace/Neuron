import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { dropPreviews, removeMissingAll, type GroupsState } from '../features/editor/tabs';
import { aliasesOf, buildWikiIndex } from '../../shared/wikilinks';
import { isCsvPath } from '../features/database/csv-table';
import { isListedFile } from '../../shared/file-kinds';
import { TOO_LARGE_TO_OPEN, tooLargeToOpen } from '../../shared/file-limits';
import { noteTags } from '../lib/note-tags';
import { readNotesBatched } from './read-notes-batched';
import type { RepositoryInfo, WorkspaceEntries } from '../electron.d';
import { hasLayoutTree, sameJson } from './layout';
import { NEURON_CONFIG_TEMPLATE, opensAsFile, SHELL_CONFIG, type NoteData, type Setter, type View } from './app-shared';

interface WorkspaceFilesDeps {
  repository: RepositoryInfo | null;
  setEditor: Setter<GroupsState>;
  setNotice: Setter<string | null>;
}

/** The workspace's files: the notes, their contents, the listing and the tags, kept up to date. */
export function useWorkspaceFiles({ repository, setEditor, setNotice }: WorkspaceFilesDeps) {
  const [notes, setNotes] = useState<string[]>([]);
  const [notesData, setNotesData] = useState<NoteData[]>([]);
  // Read by the rename and create paths, which plan link rewrites from the
  // workspace as it is at that moment.
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const notesDataRef = useRef(notesData);
  notesDataRef.current = notesData;
  // Paths this window just renamed away, and when: the watcher's report that
  // they went away is our own rename, not a file deleted outside.
  const movedAway = useRef(new Map<string, number>());
  // Every file and every alias, for resolving links and `[[` autocomplete.
  const wikiCache = useRef<{ notes: string[]; aliases: string; index: ReturnType<typeof buildWikiIndex> }>();
  const wikiIndex = useMemo(() => {
    const aliases = aliasesOf(notesData);
    const key = JSON.stringify(aliases);
    if (!wikiCache.current || wikiCache.current.notes !== notes || wikiCache.current.aliases !== key) {
      wikiCache.current = { notes, aliases: key, index: buildWikiIndex(notes, aliases) };
    }
    return wikiCache.current.index;
  }, [notes, notesData]);
  const [entries, setEntries] = useState<WorkspaceEntries | null>(null);
  const [tags, setTags] = useState<string[]>([]);

  // --- Notes ----------------------------------------------------------------
  // Every file and folder, for the tree and the explorer. A failed listing
  // leaves the previous one: it only adds to what notes already show.
  const tagCache = useRef(new WeakMap<NoteData, string[]>());
  const loadEntries = useCallback(() => window.electronAPI.listEntries().catch(() => null), []);
  const loadGeneration = useRef(0);
  const loadNotes = useCallback(async () => {
    const generation = ++loadGeneration.current;
    const current = () => generation === loadGeneration.current;
    if (!window.electronAPI) return;
    try {
      // One workspace walk: derive the note list from entries unless truncated.
      const listing = await loadEntries();
      if (!current()) return;
      const fileList = listing && !listing.truncated
        ? listing.files.filter(isListedFile).sort()
        : await window.electronAPI.listNotes();
      if (!current()) return;
      setNotes(fileList);
      if (listing) setEntries(listing);
      // An image or text file open in a tab is not a note but is still there.
      const listed = listing ? new Set(listing.files) : null;
      const text = new Set(listing?.text ?? []);
      setEditor((current) => removeMissingAll(current, (path) => fileList.includes(path)
        || (listed ? listed.has(path) && opensAsFile(path, text) : opensAsFile(path, text))));
      // Configuration is openable (in `notes`) but is not knowledge, so it stays
      // out of `notesData` (graph, tags, search, link index). Nor does a CSV
      // (data, possibly huge) or a note over 25 MB (listed, but main will not
      // read it, so no links, tags or search). The listing's size spares asking;
      // without one, main's answer says so.
      const paths = fileList.filter((path) => !path.startsWith('.neuron/') && !isCsvPath(path) && !tooLargeToOpen(listing?.info[path]?.size));
      const data = await readNotesBatched(paths, (path) => window.electronAPI.readNote(path), current);
      if (!current()) return;
      setNotesData(data.filter((note) => note.content !== TOO_LARGE_TO_OPEN));

    } catch {
      if (current()) setNotice('Could not load the workspace.');
    }
  }, [loadEntries]);

  useEffect(() => {
    if (!repository) { loadGeneration.current++; setNotes([]); setNotesData([]); setEntries(null); setTags([]); setEditor((current) => ({ ...current, groups: current.groups.map((group) => ({ ...group, selected: null })) })); return; }
    setEntries(null);
    void loadNotes();
    return () => { loadGeneration.current++; };
  }, [repository, loadNotes]);

  // The watcher says only that something appeared or went away; a burst of
  // those (a folder copied in) becomes one new listing. Coming back to the
  // window asks too: the watcher never reports a new empty folder, and the
  // file manager is where one is usually made.
  useEffect(() => {
    if (!repository || !window.electronAPI?.onWorkspaceChanged) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void loadEntries().then((listing) => { if (listing && !cancelled) setEntries(listing); });
      }, 300);
    };
    const unsubscribe = window.electronAPI.onWorkspaceChanged(refresh);
    window.addEventListener('focus', refresh);
    return () => { cancelled = true; clearTimeout(timer); unsubscribe(); window.removeEventListener('focus', refresh); };
  }, [repository, loadEntries]);

  // Main sends this once per workspace in this window, when the watcher stops
  // for want of folder watches (Linux) or file handles.
  useEffect(() => window.electronAPI?.onWatchLimit?.(() => setNotice(
    'Neuron can\'t watch every folder in this workspace, so changes made outside Neuron may not appear until you reopen the file. On Linux, raise fs.inotify.max_user_watches.',
  )), []);

  // A preview belongs to the workspace it was opened in. Keyed on the path,
  // because the same workspace re-reported is a new object.
  const repositoryPath = repository?.path ?? null;
  const repositoryPathRef = useRef(repositoryPath);
  repositoryPathRef.current = repositoryPath;
  useEffect(() => {
    setEditor(dropPreviews);
  }, [repositoryPath]);

  useEffect(() => {
    const allTags = new Set<string>();
    for (const note of notesData) {
      let cached = tagCache.current.get(note);
      if (!cached) {
        cached = noteTags(note.content);
        tagCache.current.set(note, cached);
      }
      for (const tag of cached) allTags.add(tag);
    }
    const next = Array.from(allTags).sort((a, b) => a.localeCompare(b));
    setTags((prev) => (prev.length === next.length && prev.every((t, i) => t === next[i]) ? prev : next));
  }, [notesData]);

  return {
    notes, setNotes, notesData, setNotesData, notesRef, notesDataRef, movedAway, wikiIndex, entries, tags,
    loadNotes, repositoryPathRef,
  };
}

/** The workspace's .neuron/layout.json: the one applied, one on offer, and the panel settings still to apply. */
export function useShellConfig({ repository, setView }: { repository: RepositoryInfo | null; setView: Setter<View> }) {
  const [shellConfig, setShellConfig] = useState<string | null>(null);
  const [pendingShellConfig, setPendingShellConfig] = useState<string | null>(null);
  // The applied content, readable from the file watcher, and kept in step as it
  // is set so a watcher event for our own write already compares against it.
  const shellConfigRef = useRef<string | null>(null);
  const adoptShellConfig = useCallback((content: string | null) => {
    shellConfigRef.current = content;
    setShellConfig(content);
  }, []);
  // Offer the changed file only when its meaning differs from what is applied.
  const offerShellConfig = useCallback((content: string) => {
    setPendingShellConfig(sameJson(shellConfigRef.current ?? '', content) ? null : content);
  }, []);
  // Content whose sidebar and terminal settings are still to be applied.
  const [workspacePanels, setWorkspacePanels] = useState<string | null>(null);
  const clearWorkspacePanels = useCallback(() => setWorkspacePanels(null), []);
  // Which workspace this window last opened, so its settings apply once per open.
  const openedWorkspace = useRef<string | null>(null);
  // A file holding only the sidebar and terminal keys keeps the notes view.
  const layoutShell = shellConfig && hasLayoutTree(shellConfig) ? shellConfig : null;

  useEffect(() => {
    if (!repository || !window.electronAPI) { adoptShellConfig(null); openedWorkspace.current = null; return; }
    let cancelled = false;
    // This effect also re-runs when the same workspace is merely reloaded; only
    // a newly opened one gets its starting arrangement.
    const opened = openedWorkspace.current !== repository.path;
    void (async () => {
      let content = await window.electronAPI.readNote(SHELL_CONFIG);
      if (content.startsWith('Error:')) {
        // Migrate the legacy root-level neuron.config into .neuron/layout.json.
        const legacy = await window.electronAPI.readNote('neuron.config');
        if (legacy.startsWith('Error:')) {
          if (!cancelled) { adoptShellConfig(null); openedWorkspace.current = repository.path; }
          return;
        }
        if (!cancelled) adoptShellConfig(legacy);
        await window.electronAPI.writeNote(SHELL_CONFIG, legacy);
        content = legacy;
      }
      if (cancelled) return;
      adoptShellConfig(content);
      openedWorkspace.current = repository.path;
      if (opened) setWorkspacePanels(content);
    })();
    return () => { cancelled = true; };
  }, [repository, adoptShellConfig]);

  const toggleShell = useCallback(async () => {
    if (layoutShell) { adoptShellConfig(null); return; }
    if (!window.electronAPI) return;
    const existing = await window.electronAPI.readNote(SHELL_CONFIG);
    const missing = existing.startsWith('Error:');
    // Adopted before the write, so the watcher event for it finds nothing new.
    adoptShellConfig(missing ? NEURON_CONFIG_TEMPLATE : existing);
    if (missing) await window.electronAPI.writeNote(SHELL_CONFIG, NEURON_CONFIG_TEMPLATE);
    setView('notes');
  }, [layoutShell, adoptShellConfig]);

  return {
    pendingShellConfig, setPendingShellConfig, adoptShellConfig, offerShellConfig, workspacePanels, setWorkspacePanels,
    clearWorkspacePanels, layoutShell, toggleShell,
  };
}

interface NotesWatcherDeps {
  repository: RepositoryInfo | null;
  setNotes: Setter<string[]>;
  setCreatedFolders: Setter<string[]>;
  setNotesData: Setter<NoteData[]>;
  movedAway: MutableRefObject<Map<string, number>>;
  setEditor: Setter<GroupsState>;
  docsRef: MutableRefObject<Record<string, string>>;
  setDocs: Setter<Record<string, string>>;
  followDisk: (path: string, content: string) => void;
  adoptShellConfig: (content: string | null) => void;
  setPendingShellConfig: Setter<string | null>;
  offerShellConfig: (content: string) => void;
  setNotice: Setter<string | null>;
}

/** Follows the watcher's reports of files added, changed and removed outside this window. */
export function useNotesWatcher(deps: NotesWatcherDeps) {
  const { repository, setNotes, setCreatedFolders, setNotesData, movedAway, setEditor, docsRef, setDocs, followDisk } = deps;
  const { adoptShellConfig, setPendingShellConfig, offerShellConfig, setNotice } = deps;
  useEffect(() => {
    if (!window.electronAPI?.onNotesChanged) return;
    let cancelled = false;
    const versions = new Map<string, number>();
    let shellConfigTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.electronAPI.onNotesChanged((event, path) => {
      const version = (versions.get(path) ?? 0) + 1;
      versions.set(path, version);
      if (event === 'unlink') {
        const removed = (candidate: string) => candidate === path || candidate.startsWith(path + '/');
        for (const [candidate, pendingVersion] of versions) {
          if (removed(candidate)) versions.set(candidate, pendingVersion + 1);
        }
        setNotes(current => current.filter(n => !removed(n)));
        setCreatedFolders(current => current.filter(path => !removed(path)));
        setNotesData(current => current.filter(n => !removed(n.path)));
        // Our own rename: its tabs have already followed it, and one still on
        // the old path is mid-move, not deleted.
        const ours = [...movedAway.current].some(([from, at]) => Date.now() - at < 10_000 && (path === from || path.startsWith(from + '/')));
        if (!ours) setEditor(current => removeMissingAll(current, n => !removed(n)));
      } else {
        // A text file (JSON, YAML, ...) is not a note: it never joins the notes
        // or what the graph and search read, and it is read only when open.
        const listed = isListedFile(path);
        if (!listed && !(path in docsRef.current)) return;
        void window.electronAPI.readNote(path).then(content => {
          if (cancelled || versions.get(path) !== version) return;
          if (content === TOO_LARGE_TO_OPEN) {
            // Past 25 MB: listed, never read.
            if (listed) setNotes(current => current.includes(path) ? current : [...current, path].sort());
            setNotesData(current => current.some(n => n.path === path) ? current.filter(n => n.path !== path) : current);
            setDocs(current => path in current && current[path] !== content ? { ...current, [path]: content } : current);
            return;
          }
          if (content.startsWith('Error:')) return;
          if (listed) {
            setNotes(current => current.includes(path) ? current : [...current, path].sort());
            if (!path.startsWith('.neuron/') && !isCsvPath(path)) setNotesData(current => {
              const existing = current.find(n => n.path === path);
              if (existing?.content === content) return current;
              return existing ? current.map(n => n.path === path ? { path, content } : n) : [...current, { path, content }];
            });
          }
          followDisk(path, content);
        }).catch(() => { if (!cancelled) setNotice('Could not update the changed note.'); });
      }
      if (path !== SHELL_CONFIG) return;
      // A save can arrive as several events (truncate, then the content), and
      // the first read may land between them. Read once the file has been quiet,
      // and treat an empty file as a write in progress rather than a change.
      clearTimeout(shellConfigTimer);
      shellConfigTimer = setTimeout(() => {
        void window.electronAPI?.readNote(SHELL_CONFIG).then((content) => {
          if (cancelled) return;
          if (content.startsWith('Error:')) {
            adoptShellConfig(null);
            setPendingShellConfig(null);
            return;
          }
          if (content.trim() === '') return;
          offerShellConfig(content);
        });
      }, 250);
    });
    return () => { cancelled = true; clearTimeout(shellConfigTimer); unsubscribe(); };
  }, [repository, adoptShellConfig, offerShellConfig, followDisk]);
}

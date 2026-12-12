import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  canSplit, closeGroup, closeInGroup, EMPTY_GROUPS, focusGroup, moveTab, openInGroup,
  restoreGroups, serializeGroups, splitGroup, type GroupsState, type SplitDirection,
} from '../features/editor/tabs';
import { addRecent, type RecentEntry } from '../features/workspace/workspace-explorer';
import { fileKind } from '../../shared/file-kinds';
import type { RepositoryInfo, WorkspaceEntries } from '../electron.d';
import { isUrl, opensAsFile, type Setter, type View } from './app-shared';

// The editor groups of a workspace, in the settings bridge: `editorGroups:<workspace path>`.
const GROUPS_KEY = 'editorGroups:';

interface EditorGroupsDeps {
  setView: Setter<View>;
  setExplorerFolder: Setter<string>;
  setExplorerRecents: Setter<RecentEntry[]>;
  setNotice: Setter<string | null>;
}

export function useEditorGroups({ setView, setExplorerFolder, setExplorerRecents, setNotice }: EditorGroupsDeps) {
  // The editor groups: each one's open tabs, preview and showing file, their
  // direction, and which group has focus. One state, because each change to a
  // strip moves more than one of them. The focused group's file is the one the
  // rest of the app calls "the open note".
  const [editor, setEditor] = useState<GroupsState>(EMPTY_GROUPS);
  const selectedNote = editor.groups[editor.focused]?.selected ?? null;
  // The groups' sizes as last laid out. Not state: resizing reports every frame.
  const groupSizes = useRef<number[] | null>(null);

  // The workspace explorer.
  //
  // Home is deliberately its own state rather than being inferred from
  // `selectedNote === null`. Having no file open implies the explorer, but the
  // reverse is not true: opening a new tab must show it WITHOUT
  // closing anyone's tabs, so home has to be a place you can navigate to while
  // a note is still open. Conflating the two is how the explorer either refuses
  // to appear or refuses to go away. It is the group showing home, if any.
  const [homeGroup, setHomeGroup] = useState<number | null>(null);
  const atHome = homeGroup === editor.focused;
  const editorStateRef = useRef(editor);
  editorStateRef.current = editor;

  // A preview by default: most routes here are a look at a file, and only a
  // double click, creating something or editing it says to keep the tab.
  // It opens in the focused group unless a group is named.
  const handleSelectNote = useCallback((note: string, options?: { keep?: boolean; group?: number }) => {
    // Programs and scripts never open, whichever route asked (a wiki-link, say).
    if (!isUrl(note) && fileKind(note) === 'blocked') { setNotice(`Neuron does not open programs or scripts. “${note}” stays in its folder.`); return; }
    setEditor((current) => openInGroup(current, note, options?.keep === true, options?.group ?? current.focused));
    setView('notes');
    // Opening a file leaves home, whichever route got here -- sidebar, explorer,
    // command palette or a wiki-link. One place to clear it, because a second
    // route that forgot would leave the explorer covering the note it opened.
    setHomeGroup(null);
    if (!isUrl(note)) setExplorerRecents((current) => addRecent(current, { path: note, kind: 'file' }));
    setNotice(null);
  }, []);
  const keepNote = useCallback((note: string) => handleSelectNote(note, { keep: true }), [handleSelectNote]);

  /** Show the workspace explorer in a group (the focused one) without disturbing what is already open. */
  const goHome = useCallback((folder = '', group?: number) => {
    setView('notes');
    setExplorerFolder(folder);
    const index = group ?? editorStateRef.current.focused;
    setEditor((current) => focusGroup(current, index));
    setHomeGroup(index);
    setNotice(null);
  }, []);

  // "Open to the side" is a split to the right with that file. When the editor
  // cannot split to the right any more, the file opens in the next group.
  const openToSide = useCallback((path: string) => {
    setEditor((current) => (canSplit(current, 'row')
      ? splitGroup(current, current.focused, path, 'row')
      : openInGroup(current, path, true, current.focused < current.groups.length - 1 ? current.focused + 1 : current.focused - 1)));
    setHomeGroup(null);
    setView('notes');
  }, []);

  // --- Editor groups --------------------------------------------------------
  /** A new group from a tab of group `group` (the focused one's file by default): a copy, or a move when dragged. */
  const splitEditor = useCallback((direction: SplitDirection, group?: number, path?: string, move = false) => {
    setEditor((current) => {
      const from = group ?? current.focused;
      const file = path ?? current.groups[from]?.selected;
      return file ? splitGroup(current, from, file, direction, move) : current;
    });
    setHomeGroup(null);
    setView('notes');
  }, []);
  // A group that closes leaves home behind it; the last group emptied shows home.
  const afterClose = (current: GroupsState, next: GroupsState) => {
    if (next.groups.length === 1 && !next.groups[0].tabs.length) { setExplorerFolder(''); setHomeGroup(0); }
    else if (next.groups.length !== current.groups.length) setHomeGroup(null);
    return next;
  };
  const closeTab = useCallback((group: number, note: string) => {
    setEditor((current) => afterClose(current, closeInGroup(current, group, note)));
  }, []);
  const closeEditorGroup = useCallback(() => {
    setEditor((current) => afterClose(current, closeGroup(current, current.focused)));
  }, []);
  const focusEditorGroup = useCallback((group: number) => setEditor((current) => focusGroup(current, group)), []);
  const focusNextGroup = useCallback(() => setEditor((current) => focusGroup(current, (current.focused + 1) % current.groups.length)), []);
  const moveEditorTab = useCallback((from: number, to: number, path: string, before: string | null) => {
    setEditor((current) => afterClose(current, moveTab(current, from, to, path, before)));
    setView('notes');
  }, []);

  return {
    editor, setEditor, selectedNote, groupSizes, homeGroup, atHome, editorStateRef,
    handleSelectNote, keepNote, goHome, openToSide, splitEditor, closeTab, closeEditorGroup, focusEditorGroup, focusNextGroup, moveEditorTab,
  };
}

interface GroupsPersistenceDeps {
  repository: RepositoryInfo | null;
  entries: WorkspaceEntries | null;
  noteSet: ReadonlySet<string>;
  textFiles: ReadonlySet<string>;
  editor: GroupsState;
  setEditor: Setter<GroupsState>;
  editorStateRef: MutableRefObject<GroupsState>;
  groupSizes: MutableRefObject<number[] | null>;
  repositoryPathRef: MutableRefObject<string | null>;
}

export function useGroupsPersistence({ repository, entries, noteSet, textFiles, editor, setEditor, editorStateRef, groupSizes, repositoryPathRef }: GroupsPersistenceDeps) {
  // The arrangement is remembered per workspace and per machine, beside the
  // explorer's recents. It is read back once the listing is in, so files gone
  // meanwhile are left out, and only into an editor still empty: anything the
  // user opened before it arrived wins.
  const groupsLoadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!repository || !entries || !window.electronAPI || groupsLoadedFor.current === repository.path) return;
    const workspace = repository.path;
    const listed = new Set(entries.files);
    const exists = (path: string) => noteSet.has(path) || (listed.has(path) && opensAsFile(path, textFiles));
    let cancelled = false;
    void Promise.all([
      window.electronAPI.settings.get<unknown>(GROUPS_KEY + workspace),
      window.electronAPI.settings.get<unknown>('editorSplit'),
    ]).then(([stored, legacy]) => {
      if (cancelled) return;
      groupsLoadedFor.current = workspace;
      const restored = restoreGroups(stored, exists);
      const current = editorStateRef.current;
      const empty = current.groups.length === 1 && !current.groups[0].tabs.length;
      let next = restored && empty ? restored.state : current;
      if (restored && empty) groupSizes.current = restored.sizes;
      // The side pane this replaced kept one note beside the editor in a
      // setting of its own. Once: that note becomes a group to the right.
      if (legacy != null) {
        void window.electronAPI.settings.set('editorSplit', null);
        if (typeof legacy === 'string' && exists(legacy) && canSplit(next, 'row') && !next.groups.some((group) => group.selected === legacy)) {
          next = { ...splitGroup(next, next.focused, legacy, 'row'), focused: next.focused };
        }
      }
      if (next !== current) setEditor(next);
    }).catch(() => { if (!cancelled) groupsLoadedFor.current = workspace; });
    return () => { cancelled = true; };
  }, [repository, entries, noteSet, textFiles]);

  // Stored a moment after the last change, for the workspace it belongs to.
  const saveGroupsTimer = useRef<ReturnType<typeof setTimeout>>();
  const saveGroups = useCallback(() => {
    const workspace = groupsLoadedFor.current;
    if (!workspace || workspace !== repositoryPathRef.current) return;
    const stored = serializeGroups(editorStateRef.current, groupSizes.current ?? undefined);
    clearTimeout(saveGroupsTimer.current);
    saveGroupsTimer.current = setTimeout(() => { void window.electronAPI?.settings.set(GROUPS_KEY + workspace, stored); }, 150);
  }, []);
  useEffect(saveGroups, [editor, saveGroups]);
  const onGroupSizes = useCallback((sizes: number[]) => { groupSizes.current = sizes; saveGroups(); }, [saveGroups]);

  return { onGroupSizes };
}

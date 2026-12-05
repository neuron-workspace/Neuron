import { useCallback, useMemo } from 'react';
import { keepTab, mapGroup, type GroupsState, type SplitDirection } from '../features/editor/tabs';
import { type GroupContext, type SaveState } from '../features/editor/EditorGroup';
import { type FileAction } from './FileActionDialog';
import WorkspaceExplorer from '../features/workspace/WorkspaceExplorer';
import { type RecentEntry } from '../features/workspace/workspace-explorer';
import { type WikiIndex } from '../../shared/wikilinks';
import type { RepositoryInfo, WorkspaceEntries } from '../electron.d';
import { getKindSurface, getSurface, type SaveResult } from '.';
import { kindIn, type EditorMode, type NoteData, type PropertiesSettings, type Setter } from './app-shared';

interface EditorContextsDeps {
  repository: RepositoryInfo | null;
  notes: string[];
  notesData: NoteData[];
  wikiIndex: WikiIndex;
  tags: string[];
  entries: WorkspaceEntries | null;
  noteSet: ReadonlySet<string>;
  textFiles: ReadonlySet<string>;
  explorerFiles: string[];
  explorerOther: string[];
  explorerFolders: string[];
  explorerFolder: string;
  navigateExplorer: (folder: string) => void;
  explorerRecents: RecentEntry[];
  clearExplorerRecents: () => void;
  revealFile: (path: string) => void;
  colorScheme: 'light' | 'dark';
  wide: boolean;
  propsSettings: PropertiesSettings;
  editorModes: Record<string, EditorMode>;
  setEditorModes: Setter<Record<string, EditorMode>>;
  surfaceSourceMode: Record<string, boolean>;
  setSurfaceSourceMode: Setter<Record<string, boolean>>;
  docs: Record<string, string>;
  saveStates: Record<string, SaveState>;
  writeDoc: (path: string, value: string) => Promise<SaveResult | null>;
  conflicts: Record<string, true>;
  keepMyVersion: (path: string) => Promise<void>;
  takeDiskVersion: (path: string) => Promise<void>;
  setSelectedTag: Setter<string | null>;
  atHome: boolean;
  setEditor: Setter<GroupsState>;
  handleSelectNote: (note: string, options?: { keep?: boolean; group?: number }) => void;
  openToSide: (path: string) => void;
  closeTab: (group: number, note: string) => void;
  goHome: (folder?: string, group?: number) => void;
  focusEditorGroup: (group: number) => void;
  splitEditor: (direction: SplitDirection, group?: number, path?: string, move?: boolean) => void;
  moveEditorTab: (from: number, to: number, path: string, before: string | null) => void;
  createNote: (relativePath: string, content?: string, companions?: { path: string; content: string }[]) => Promise<boolean>;
  createSectionFolder: (path: string) => Promise<boolean>;
  openWebsite: () => void;
  setFileAction: Setter<FileAction | null>;
  moveInto: (path: string, folder: string) => void;
}

/** What the explorer and every editor group share, from the rest of the app. */
export function useEditorContexts(deps: EditorContextsDeps) {
  const { repository, notes, notesData, wikiIndex, tags, entries, noteSet, textFiles, explorerFiles, explorerOther, explorerFolders } = deps;
  const { explorerFolder, navigateExplorer, explorerRecents, clearExplorerRecents, revealFile, colorScheme, wide, propsSettings } = deps;
  const { editorModes, setEditorModes, surfaceSourceMode, setSurfaceSourceMode, docs, saveStates, writeDoc, conflicts, keepMyVersion, takeDiskVersion } = deps;
  const { setSelectedTag, atHome, setEditor, handleSelectNote, openToSide, closeTab, goHome, focusEditorGroup, splitEditor, moveEditorTab } = deps;
  const { createNote, createSectionFolder, openWebsite, setFileAction, moveInto } = deps;

  // Which surface a file opens in: by extension, or, for a file outside the
  // note listing, by kind (an image, a video, a text file).
  const surfaceFor = useCallback((path: string) => {
    const byKind = !noteSet.has(path) ? getKindSurface(kindIn(path, textFiles)) : undefined;
    return { Surface: getSurface(path) ?? byKind, byKind: !!byKind };
  }, [noteSet, textFiles]);

  const explorerState = useMemo(() => ({
    atHome, repositoryName: repository?.name ?? 'Workspace', paths: explorerFiles,
    otherFiles: explorerOther, fileInfo: entries?.info ?? {}, skipped: entries?.skipped ?? 0, truncated: entries?.truncated ?? false,
    folders: explorerFolders, notesData, folder: explorerFolder, navigate: navigateExplorer,
    openFile: handleSelectNote, openToSide, createNote, createFolder: createSectionFolder, reveal: revealFile,
    editorModes, recents: explorerRecents, clearRecents: clearExplorerRecents,
    fileAction: setFileAction, moveInto,
  }), [atHome, repository, explorerFiles, explorerOther, entries, explorerFolders, notesData, explorerFolder, navigateExplorer,
    handleSelectNote, openToSide, createNote, createSectionFolder, revealFile, editorModes, explorerRecents, clearExplorerRecents, moveInto]);

  // What every editor group shares: the files' one copy and one save path, and
  // the actions each group's tabs and drops call with its index.
  const groupContext = useMemo<GroupContext>(() => ({
    notes, wikiIndex, tags, notesData, colorScheme, wide, properties: propsSettings,
    editorModes, onEditorMode: (path, mode) => setEditorModes((prev) => ({ ...prev, [path]: mode })),
    surfaceSource: surfaceSourceMode, onSurfaceSource: (path, source) => setSurfaceSourceMode((prev) => ({ ...prev, [path]: source })),
    docs, saveStates, onChange: writeDoc,
    conflicts, onKeepMine: keepMyVersion, onUseDisk: (path) => { void takeDiskVersion(path); },
    surfaceFor, fileSize: (path) => entries?.info[path]?.size, onTagClick: setSelectedTag,
    home: (
      // What used to be a blank "Choose a note to begin" panel. Nothing selected
      // means the explorer at the workspace root; the tabs, if any, are untouched.
      <WorkspaceExplorer
        repositoryName={explorerState.repositoryName}
        paths={explorerState.paths}
        otherFiles={explorerState.otherFiles}
        fileInfo={explorerState.fileInfo}
        skipped={explorerState.skipped}
        truncated={explorerState.truncated}
        onReveal={explorerState.reveal}
        folder={explorerState.folder}
        onNavigate={explorerState.navigate}
        onOpenFile={explorerState.openFile}
        recents={explorerState.recents}
        onClearRecents={explorerState.clearRecents}
        folders={explorerState.folders}
        notesData={explorerState.notesData}
        onCreateNote={explorerState.createNote}
        onCreateFolder={explorerState.createFolder}
        onOpenToSide={explorerState.openToSide}
        onFileAction={explorerState.fileAction}
        onMoveInto={explorerState.moveInto}
      />
    ),
    onOpen: (path, group) => handleSelectNote(path, { group }),
    onKeep: (group, path) => setEditor((current) => mapGroup(current, group, (tabs) => keepTab(tabs, path))),
    onClose: closeTab,
    onNewTab: (group) => goHome('', group),
    onNewBrowser: (group) => { focusEditorGroup(group); openWebsite(); },
    onFocus: focusEditorGroup,
    onSplit: (group, path, direction, move) => splitEditor(direction, group, path, move),
    onMoveTab: moveEditorTab,
  }), [notes, wikiIndex, tags, notesData, colorScheme, wide, propsSettings, editorModes, surfaceSourceMode, docs, saveStates, writeDoc, surfaceFor, entries,
    conflicts, keepMyVersion, takeDiskVersion, explorerState, handleSelectNote, closeTab, goHome, focusEditorGroup, openWebsite, splitEditor, moveEditorTab]);

  return { surfaceFor, explorerState, groupContext };
}

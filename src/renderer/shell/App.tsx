import { cn } from '../lib/utils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Sidebar from './Sidebar';
import TitleBar, { WorkspaceDropdown } from './TitleBar';
import StatusBar from './StatusBar';
import Workbench from './Workbench';
import FloatingGraph from '../features/graph/FloatingGraph';
import RepositoryOnboarding from '../features/workspace/RepositoryOnboarding';
import { isCsvPath } from '../features/database/csv-table';
import { requestReveal } from '../features/search/reveal';
import { canSplit } from '../features/editor/tabs';
import FileActionDialog, { type FileAction } from './FileActionDialog';
import ConflictsPanel from '../features/settings/ConflictsPanel';
import CommandPalette from '../features/search/CommandPalette';
import ChromeImportDialog from './ChromeImportDialog';
import EditorGroups, { EditorGroupHeader, ShellSplitZones } from '../features/editor/EditorGroup';
import type { SettingsSection } from '../../shared/workspace-windows';
import ComponentGallery from '../features/settings/ComponentGallery';
import { TooltipProvider } from '../components/ui/tooltip';
import { PluginProvider } from '../plugins/host';
import { builtinPlugins } from '../plugins/builtin';
import LayoutSurface from './LayoutSurface';
import './ImageSurface'; // registers the image surface
import './MediaSurface'; // registers the video and audio surface
import './TextSurface'; // registers the plain text surface
import '../features/html-views/HtmxViewSurface'; // registers the .html view surface
import '../features/database/DbSurface'; // registers the .db database surface
import '../features/board/BoardSurface';
import '../features/canvas/CanvasSurface'; // registers the .canvas JSON Canvas surface
import './MermaidSurface'; // registers the Mermaid diagram surface
import '../features/database/CsvSurface'; // registers the .csv table surface
import { DEFAULT_LAYOUT } from '../lib/layout';
import { ExplorerProvider } from '../features/workspace/explorer-state';
import { registerTerminalOpener } from '../features/terminal/terminal-bus';
import { type SidebarMode } from './ActivityRail';
import { useWorkbenchLayout } from './useWorkbenchLayout';
import { PRESETS } from '../lib/theme';
import { isSearchableText, isUrl, SHELL_CONFIG, type EditorMode, type View } from './app-shared';
import { NoticeCallout, ShellNotices, TerminalShortcut, WorkspacePanelsApplier } from './AppParts';
import { useAppSettings } from './useAppSettings';
import { useSavedLayouts } from './useSavedLayouts';
import { useRepository } from './useRepository';
import { useExplorerLists, useExplorerState } from './useExplorer';
import { useEditorGroups, useGroupsPersistence } from './useEditorGroups';
import { useNotesWatcher, useShellConfig, useWorkspaceFiles } from './useWorkspaceSession';
import { useDocuments } from './useDocuments';
import { useFileOperations } from './useFileOperations';
import { useEditorContexts } from './useEditorContexts';
import { useKeybindings } from './useKeybindings';
import { useWorkspacePermission } from './useWorkspacePermission';
import { usePublishAction } from '../features/publish/usePublishAction';

export default function App() {
  const [view, setView] = useState<View>('notes');
  const [editorModes, setEditorModes] = useState<Record<string, EditorMode>>({});
  const [notice, setNotice] = useState<string | null>(null);
  // A notice that reports what Neuron did rather than what went wrong.
  const [info, setInfo] = useState<string | null>(null);
  const [fileAction, setFileAction] = useState<FileAction | null>(null);
  const [chromeImportOpen, setChromeImportOpen] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);

  // Workbench layout: which shell regions are visible. Persisted per user.
  const { layout, setLayout, layoutRef, zenPrevRef, commitLayout, patchLayout } = useWorkbenchLayout(setNotice);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>('files');
  const { appearance, bindings, propsSettings, wide, layoutReady } = useAppSettings({ setLayout, setNotice });

  // Settings is about the app, not this workspace, so it opens in a window of
  // its own. There is no in-page fallback: without the bridge there is no app.
  const openSettings = useCallback((section: SettingsSection) => {
    void window.electronAPI?.windowControls?.openPage(section);
  }, []);
  const openPlugins = useCallback(() => openSettings('plugins'), [openSettings]);

  const sidebarOpen = layout.sidebar;
  const rightPanelOpen = layout.rightPanel;
  const bottomPanelOpen = layout.bottomPanel;
  const { savedLayouts, applySavedLayout, layoutSwitcher } = useSavedLayouts({ layout, layoutRef, zenPrevRef, commitLayout, setNotice });
  const setSidebarOpen = (fn: (v: boolean) => boolean) => patchLayout({ sidebar: fn(layoutRef.current.sidebar) });
  const setPanelDockOpen = (fn: ((v: boolean) => boolean) | boolean) => patchLayout({ rightPanel: typeof fn === 'boolean' ? fn : fn(layoutRef.current.rightPanel) });
  const graphOverlayOpen = layout.graphOverlay;
  const toggleGraphOverlay = () => patchLayout({ graphOverlay: !layoutRef.current.graphOverlay });
  // The graph floats over the notes view. Asked for from the component gallery,
  // it brings the notes back rather than turning on where it cannot be seen.
  const showOrToggleGraph = () => {
    if (view === 'notes') { toggleGraphOverlay(); return; }
    setView('notes');
    if (!layoutRef.current.graphOverlay) patchLayout({ graphOverlay: true });
  };
  const setBottomPanelOpen = (fn: ((v: boolean) => boolean) | boolean) => patchLayout({ bottomPanel: typeof fn === 'boolean' ? fn : fn(layoutRef.current.bottomPanel) });

  // A <Run /> button in a note reveals the terminal it is about to write to.
  // Running a command into a panel the user cannot see would hide the one part
  // of this that makes it reviewable.
  // Its tab is selected too: opening the dock alone left another tab (such as
  // Automations) on screen, the terminal unmounted, and the command queued.
  // Filled by <TerminalShortcut />, which can see the plugin panels.
  const showTerminalRef = useRef<(() => boolean) | null>(null);
  useEffect(() => registerTerminalOpener(() => {
    if (showTerminalRef.current?.()) return;
    const dock = layoutRef.current.panels['terminal:terminal.panel']?.dock ?? 'bottom';
    patchLayout({ [`${dock}Panel`]: true });
  }), [patchLayout]);
  // The plugin list lives below App (inside PluginProvider), so the shortcut
  // reaches the terminal toggle through this ref, filled by <TerminalShortcut />.
  const toggleTerminalRef = useRef<(() => void) | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [surfaceSourceMode, setSurfaceSourceMode] = useState<Record<string, boolean>>({});

  const { repository, recents, repoReady, reloadRepoState, createRepository, openRepository, switchRepository } = useRepository(setNotice);
  const { readOnly, denied } = useWorkspacePermission(repository?.path);
  const {
    explorerFolder, setExplorerFolder, createdFolders, setCreatedFolders, revealedFolder, setRevealedFolder,
    explorerRecents, setExplorerRecents, navigateExplorer, clearExplorerRecents,
  } = useExplorerState({ repository, setNotice });
  const {
    editor, setEditor, selectedNote, groupSizes, homeGroup, atHome, editorStateRef,
    handleSelectNote, keepNote, goHome, openToSide, splitEditor, closeTab, closeEditorGroup, focusEditorGroup, focusNextGroup, moveEditorTab,
  } = useEditorGroups({ setView, setExplorerFolder, setExplorerRecents, setNotice });
  const {
    notes, setNotes, notesData, setNotesData, notesRef, notesDataRef, movedAway, wikiIndex, entries, tags, loadNotes, repositoryPathRef,
  } = useWorkspaceFiles({ repository, setEditor, setNotice });
  const { noteSet, textFiles, openFiles, otherFiles, treeFolders, explorerOther, explorerFiles, explorerFolders, revealFile } = useExplorerLists({ notes, entries, createdFolders, setExplorerRecents, setNotice });
  const {
    pendingShellConfig, setPendingShellConfig, adoptShellConfig, offerShellConfig, workspacePanels, setWorkspacePanels,
    clearWorkspacePanels, layoutShell, toggleShell,
  } = useShellConfig({ repository, setView });
  const {
    docs, docsRef, setDocs, saveStates, setSaveStates, noteContent, saveState, onDisk, conflicts, followDisk, writeDoc, keepMyVersion, takeDiskVersion,
  } = useDocuments({ editor, selectedNote, setEditor, setNotesData, setNotice, offerShellConfig, permissionDenied: denied, readOnly, workspacePath: repository?.path });
  useNotesWatcher({ repository, setNotes, setCreatedFolders, setNotesData, movedAway, setEditor, docsRef, setDocs, followDisk, adoptShellConfig, setPendingShellConfig, offerShellConfig, setNotice });
  const { onGroupSizes } = useGroupsPersistence({ repository, entries, noteSet, textFiles, editor, setEditor, editorStateRef, groupSizes, repositoryPathRef });
  const {
    createNote, createSectionFolder, handleDeleteNote, movePath, moveInto, requestCreate, requestCreateKind, requestCreateFolder, createSurfaceFile, openWebsite,
  } = useFileOperations({
    notes, notesRef, notesDataRef, setNotesData, movedAway, loadNotes, selectedNote, setEditor, handleSelectNote,
    docsRef, setDocs, setSaveStates, onDisk, writeDoc, setEditorModes, setSurfaceSourceMode,
    createdFolders, setCreatedFolders, setRevealedFolder, setExplorerFolder, setExplorerRecents, setSidebarMode, setNotice, setInfo,
  });

  const handleContentChange = useCallback((value: string) => { if (selectedNote) void writeDoc(selectedNote, value); }, [selectedNote, writeDoc]);
  const onFileAction = usePublishAction({ notes, docsRef, writeDoc, setFileAction, setNotice });

  const colorScheme = PRESETS[appearance.preset]?.colorScheme ?? 'dark';
  const { surfaceFor, explorerState, groupContext } = useEditorContexts({
    repository, notes, notesData, wikiIndex, tags, entries, noteSet, textFiles, explorerFiles, explorerOther, explorerFolders,
    explorerFolder, navigateExplorer, explorerRecents, clearExplorerRecents, revealFile, colorScheme, wide, propsSettings,
    editorModes, setEditorModes, surfaceSourceMode, setSurfaceSourceMode, docs, saveStates, writeDoc, conflicts, keepMyVersion, takeDiskVersion,
    atHome, setEditor, handleSelectNote, openToSide, closeTab, goHome, focusEditorGroup, splitEditor, moveEditorTab,
    createNote, createSectionFolder, openWebsite, setFileAction: onFileAction, moveInto, readOnly,
  });

  // --- Derived --------------------------------------------------------------
  // CSV tables are found by name in the sidebar search; their contents are not read for it.
  const searchableFiles = useMemo(
    () => [...notesData, ...notes.filter(isCsvPath).map((path) => ({ path, content: '' }))],
    [notesData, notes],
  );
  // Text files (JSON, YAML, logs, code, unknown names that start as text): the
  // search reads these itself when it runs, so they never join notesData.
  // Configuration under .neuron/ is not something you wrote, as for notes.
  const searchTextFiles = useMemo(
    () => openFiles.filter((path) => isSearchableText(path, textFiles)),
    [openFiles, textFiles],
  );
  const fileSizeOf = useCallback((path: string) => entries?.info[path]?.size, [entries]);
  const openAt = useCallback((path: string, line: number) => {
    requestReveal(path, line);
    handleSelectNote(path);
  }, [handleSelectNote]);

  const bridge = useMemo(() => ({
    activeNote: selectedNote,
    noteContent,
    notes,
    notesData,
    openNote: handleSelectNote,
    createNote,
    refreshNotes: loadNotes,
  }), [selectedNote, noteContent, notes, notesData, handleSelectNote, createNote, loadNotes]);

  useKeybindings({
    bindings, layoutRef, patchLayout, setPaletteOpen, requestCreate: readOnly ? async () => {} : requestCreate, createSurfaceFile: readOnly ? async () => {} : createSurfaceFile, openWebsite,
    setSidebarOpen, setPanelDockOpen, setBottomPanelOpen, toggleTerminalRef, toggleGraphOverlay, splitEditor,
  });

  const browsing = isUrl(selectedNote);
  const Surface = selectedNote && !browsing ? surfaceFor(selectedNote).Surface : undefined;

  // Home wins over a group's file, which is what lets the New tab action show
  // the explorer without closing tabs -- they stay in the strip, and clicking
  // one calls handleSelectNote, which clears home and brings it back.
  const notesView = (
    <EditorGroups ctx={groupContext} state={editor} homeGroup={homeGroup} zen={layout.zen} sizes={groupSizes.current} onSizes={onGroupSizes} />
  );

  // The layout shell holds a split editor in its editor slot, and a single
  // group's plain note; zen shows one group, so it is single there.
  const shellGroups = !!layoutShell && editor.groups.length > 1 && !layout.zen;
  const inShell = view === 'notes' && !!layoutShell && (shellGroups || (!Surface && !browsing));
  let mainContent: React.ReactNode;
  if (view === 'gallery') {
    mainContent = <ComponentGallery colorScheme={colorScheme} />;
  } else if (inShell) {
    // With one group the shell handles plain notes in its editor slot; surface
    // files (.html, .db, .canvas) and browser tabs are full-page documents, so they
    // fall through to the plain editor. A split editor goes into the slot whole,
    // every group rendering its own files as it does without a shell.
    mainContent = (
      <div className="flex h-full w-full flex-col">
        <div className="min-h-0 flex-1">
          <LayoutSurface
            readOnly={readOnly}
            editorGroups={shellGroups ? notesView : undefined}
            // One group: the shell's editor panel is that group, so dragging
            // a tab to its right or bottom edge makes the first split.
            editorZones={shellGroups ? undefined : <ShellSplitZones ctx={groupContext} state={editor} />}
            editorHeader={<EditorGroupHeader ctx={groupContext} state={editor} index={editor.focused} showsHome={atHome} inLayout />}
            path={SHELL_CONFIG}
            content={layoutShell}
            notesData={notesData}
            onSelectNote={handleSelectNote}
            selectedNote={selectedNote}
            noteContent={noteContent}
            onChangeNote={handleContentChange}
            colorScheme={colorScheme}
            tagSuggestions={tags}
            removeEmptyFrontmatter={propsSettings.removeEmpty}
            defaultPropertiesCollapsed={propsSettings.collapsedByDefault}
          />
        </div>
      </div>
    );
  } else {
    mainContent = notesView;
  }

  const noticeCallout = notice && <NoticeCallout notice={notice} onDismiss={() => setNotice(null)} />;

  return (
    <PluginProvider catalog={builtinPlugins} bridge={bridge} workspace={repository?.path ?? null}>
      <ExplorerProvider value={explorerState}>
      <TooltipProvider delayDuration={300}>
        {/* Zen removes the chrome, the status bar with it; its own setting is untouched. */}
        <div className={`workspace-grid app-shell font-sans${layout.statusBar && !layout.zen ? '' : ' no-status'}${layout.zen ? ' zen' : ''}`}>
          <TitleBar
            layoutSwitcher={layoutSwitcher}
            repository={repository}
            recents={recents}
            activeNote={view === 'notes' ? selectedNote : null}
            sidebarOpen={sidebarOpen}
            rightPanelOpen={rightPanelOpen}
            graphOpen={graphOverlayOpen}
            bottomPanelOpen={bottomPanelOpen}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            onTogglePanelDock={() => setPanelDockOpen((v) => !v)}
            onToggleGraph={showOrToggleGraph}
            onToggleBottomPanel={() => setBottomPanelOpen((v) => !v)}
            onManageWorkspaces={() => openSettings('workspaces')}
            onOpenWorkspaceSettings={() => openSettings('general')}
            onOpenCommandPalette={() => setPaletteOpen(true)}
            onOpenSettings={() => openSettings('appearance')}
            onOpenPlugins={openPlugins}
            onSwitchRepo={switchRepository}
            onReloadRecents={reloadRepoState}
            onOpenRepo={openRepository}
            onCreateRepo={createRepository}
            layout={layout}
            onLayoutChange={patchLayout}
            onResetLayout={() => { zenPrevRef.current = null; commitLayout({ ...DEFAULT_LAYOUT }); }}
          />

          {!repoReady ? (
            <div className="grid place-items-center text-sm text-[var(--ink-muted)]">Loading…</div>
          ) : !repository ? (
            <RepositoryOnboarding recents={recents} onSwitch={switchRepository} onCreate={createRepository} onOpen={openRepository}
              onReload={reloadRepoState} notice={noticeCallout} />
          ) : (
            <div className="shell-workspace flex min-h-0 min-w-0 overflow-hidden">
            <Workbench layout={layout} onLayoutChange={patchLayout} onOpenMarketplace={openPlugins}
              sidebar={
                <Sidebar
                  readOnly={readOnly}
                  workspaceMenu={<WorkspaceDropdown repository={repository} recents={recents} onOpenRepo={openRepository} onCreateRepo={createRepository} onSwitchRepo={switchRepository} onReloadRecents={reloadRepoState} onOpenWorkspaceSettings={() => openSettings('general')} onManageWorkspaces={() => openSettings('workspaces')} />}
                  collapsed={layout.sidebarCollapsed}
                  onToggleCollapsed={() => patchLayout({ sidebarCollapsed: !layout.sidebarCollapsed })}
                  onSelectMode={(mode) => { setSidebarMode(mode); setView('notes'); }}
                  sidebarSide={layout.sidebarSide}
                  onMoveSidebar={(side) => patchLayout({ sidebarSide: side })}
                  notes={notes}
                  notesData={searchableFiles}
                  selectedNote={selectedNote}
                  onSelectNote={handleSelectNote}
                  onKeepNote={keepNote}
                  onDeleteNote={handleDeleteNote}
                  onRequestCreate={requestCreate}
                  onRequestCreateFolder={requestCreateFolder}
                  onRequestCreateKind={requestCreateKind}
                  onRefresh={loadNotes}
                  view={view}
                  mode={sidebarMode}
                  repositoryName={repository.name}
                  folders={treeFolders}
                  otherFiles={otherFiles}
                  openFiles={openFiles}
                  textFiles={searchTextFiles}
                  fileSize={fileSizeOf}
                  onOpenAt={openAt}
                  onReveal={revealFile}
                  revealedFolder={revealedFolder}
                  onFileAction={readOnly ? undefined : onFileAction}
                  onMoveInto={readOnly ? undefined : moveInto}
                />
              }>
              {/* One card, or one per group when the editor is split, like the docks. */}
              <main className={cn('relative flex h-full w-full min-w-0 flex-col overflow-hidden',
                !inShell && !(view === 'notes' && editor.groups.length > 1 && !layout.zen) && 'shell-card')}>
                {readOnly && <div role="status" className="shrink-0 border-b px-4 py-2 text-sm">This workspace is read-only because its folder cannot be written. Restore folder write permission to edit or create files.</div>}
                {noticeCallout}
                <ShellNotices info={info} notice={notice} onDismissInfo={() => setInfo(null)}
                  pendingShellConfig={pendingShellConfig} onDismissPending={() => setPendingShellConfig(null)}
                  onUpdateView={() => { adoptShellConfig(pendingShellConfig); setWorkspacePanels(pendingShellConfig); setPendingShellConfig(null); setView('notes'); }} />
                {mainContent}
                {/* Notes only. It is a map of the workspace, so it
                    has nothing to say over the component gallery --
                    and it used to cover page controls, which an E2E
                    click timeout caught. Anchored to
                    <main> rather than the notes view because a
                    workspace with a shell config renders a layout
                    instead of notesView, and the map is just as
                    useful there. Not the window, so it never covers
                    the sidebar or status bar. Zen mode exists to
                    remove chrome, so it hides this too. */}
                {graphOverlayOpen && !layout.zen && view === 'notes' && (
                  <FloatingGraph
                    key={repository?.path}
                    notesData={notesData}
                    selectedNote={selectedNote}
                    onSelectNote={handleSelectNote}
                    onClose={toggleGraphOverlay}
                  />
                )}
              </main>
            </Workbench>
            </div>
          )}

          {layout.statusBar && !layout.zen && <StatusBar activeNote={view === 'notes' ? selectedNote : null} saveState={saveState} layout={layout} onLayoutChange={patchLayout} onOpenPlugins={openPlugins} terminalChord={bindings['toggle-terminal']} onOpenConflicts={() => setConflictsOpen(true)} />}
          <TerminalShortcut toggleRef={toggleTerminalRef} showRef={showTerminalRef} layout={layout} onLayoutChange={patchLayout} onOpenPlugins={openPlugins} />
          <WorkspacePanelsApplier content={workspacePanels} layoutReady={layoutReady} layout={layout} onLayoutChange={patchLayout} onDone={clearWorkspacePanels} />
        </div>

        <ChromeImportDialog open={chromeImportOpen} onOpenChange={setChromeImportOpen} onImported={setNotice} />
        <ConflictsPanel open={conflictsOpen} onOpenChange={setConflictsOpen}
          onOpenBoth={(orig, copy) => { handleSelectNote(orig, { keep: true }); openToSide(copy); setConflictsOpen(false); }}
          onResolved={(orig) => { void loadNotes(); if (orig) void window.electronAPI.readNote(orig).then((text) => followDisk(orig, text)); }} />
        <FileActionDialog action={fileAction} folders={treeFolders} onClose={() => setFileAction(null)} onMove={readOnly ? async () => 'This workspace is read-only.' : movePath} />
        <CommandPalette
          readOnly={readOnly}
          recents={recents}
          onOpenRepo={openRepository}
          onCreateRepo={createRepository}
          onSwitchRepo={switchRepository}
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          notes={notes}
          onSelectNote={handleSelectNote}
          onOpenMarketplace={openPlugins}
          onOpenSettings={() => openSettings('appearance')}
          onOpenConflicts={() => setConflictsOpen(true)}
          onCreate={() => { if (!readOnly) requestCreate(); }}
          onCreateSurface={() => { if (!readOnly) createSurfaceFile(); }}
          onCreateKind={(kind) => { if (!readOnly) requestCreateKind(kind); }}
          onOpenWebsite={openWebsite}
          onOpenGallery={() => setView('gallery')}
          onToggleShell={toggleShell}
          shellActive={!!layoutShell}
          onToggleGraph={showOrToggleGraph}
          graphActive={graphOverlayOpen}
          onImportChromeLogins={() => setChromeImportOpen(true)}
          layout={layout}
          onLayoutChange={patchLayout}
          onResetLayout={() => { zenPrevRef.current = null; commitLayout({ ...DEFAULT_LAYOUT, panels: {} }); }}
          savedLayouts={savedLayouts}
          onApplySavedLayout={applySavedLayout}
          onSearchNotes={() => { setView('notes'); patchLayout({ sidebar: true, sidebarCollapsed: false }); setSidebarMode('search'); }}
          editorGroups={editor.groups.length}
          canSplitRight={!!selectedNote && !atHome && canSplit(editor, 'row')}
          canSplitDown={!!selectedNote && !atHome && canSplit(editor, 'column')}
          onSplitEditor={splitEditor}
          onCloseEditorGroup={closeEditorGroup}
          onFocusNextGroup={focusNextGroup}
          bindings={bindings}
        />
      </TooltipProvider>
      </ExplorerProvider>
    </PluginProvider>
  );
}

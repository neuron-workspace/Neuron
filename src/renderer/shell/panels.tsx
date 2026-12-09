import { ChevronDown, Eye, Pencil, Columns2 } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuCheckboxItem } from '../components/ui/dropdown-menu';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { cursorToLine, useReveal } from '../features/search/reveal';
import { aliasesOf, buildWikiIndex } from '../../shared/wikilinks';
import { WikiCompletionContext } from '../features/editor/wiki-completion';
import { createPortal } from 'react-dom';
import Editor from '../features/editor/Editor';
import GraphCanvas from '../features/graph/GraphCanvas';
import MDXPreview from '../features/editor/MDXPreview';
import WorkspaceExplorer from '../features/workspace/WorkspaceExplorer';
import { useExplorer, type ExplorerState } from '../features/workspace/explorer-state';
import type { SurfaceProps } from './index';
import type { PanelSpec } from './layout';
import { TooLargeMessage } from './FileNotices';
import { TOO_LARGE_TO_OPEN } from '../../shared/file-limits';
// The shell layout renders its own previews, so a workspace with a
// .neuron/layout.json never reaches the editor groups' task toggle. It shares
// the one in lib/task-line rather than keeping a copy: two copies is exactly
// how reading-mode checkboxes stayed dead here after being fixed there.
import { toggleTaskLine } from '../features/editor/task-line';

export interface PanelContext {
  spec: PanelSpec;
  surface: SurfaceProps;
}

export type PanelRenderer = (context: PanelContext) => JSX.Element;

const registry = new Map<string, PanelRenderer>();

export function registerPanel(kind: string, renderer: PanelRenderer): void {
  registry.set(kind, renderer);
}

export function getPanel(kind: string): PanelRenderer | undefined {
  return registry.get(kind);
}

/** The link index for a layout's notes, aliases included. */
function useWikiIndex(notesData: SurfaceProps['notesData']) {
  return useMemo(() => buildWikiIndex(notesData.map((note) => note.path), aliasesOf(notesData)), [notesData]);
}

function folderOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(0, i + 1) : '';
}

function GraphPanel({ spec, surface }: PanelContext) {
  // Default to the whole workspace. scope:'active' filtered to the current note
  // and its links, which in practice drew one node in a full-height column --
  // the shape of the workspace is the information, and a graph of one is none.
  // A layout can still ask for a narrower scope explicitly.
  return (
    <div className="h-full">
      <GraphCanvas
        notesData={surface.notesData}
        scope={spec.scope === 'active' || spec.scope === 'folder' ? spec.scope : 'repo'}
        folder={typeof spec.root === 'string' ? spec.root : folderOf(surface.selectedNote ?? surface.path)}
        onSelectNote={surface.onSelectNote}
        selectedNote={surface.selectedNote}
        emptyHint="Links between notes appear here."
      />
    </div>
  );
}

export type EditMode = 'reading' | 'live' | 'split';

/** The one place the three view modes are named, shared with App's own switch
    so a note does not offer "Reading view" in one shell and "reading" in the
    other. */
/** Element id of the slot in App's note header that the editor panel's view-mode
    switch renders into, so it costs no row of its own. */
export const EDITOR_MODE_SLOT = 'editor-mode-slot';

export function ViewModeSelect({ value, onChange }: { value: EditMode; onChange: (mode: EditMode) => void }) {
  const picked = useRef(false);
  const modes = { reading: { label: 'Read', Icon: Eye }, live: { label: 'Live', Icon: Pencil }, split: { label: 'Split', Icon: Columns2 } };
  const current = modes[value] ?? modes.reading;
  const CurrentIcon = current.Icon;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button aria-label="View mode" className="interactive flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]">
      <CurrentIcon className="h-3.5 w-3.5" aria-hidden /> {current.label} <ChevronDown className="h-3 w-3" />
    </button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="min-w-[8.5rem] data-[state=closed]:!animate-none"
      onCloseAutoFocus={(event) => { if (picked.current) { picked.current = false; event.preventDefault(); } }}>
      {(['reading', 'live', 'split'] as const).map((mode) =>
        <DropdownMenuCheckboxItem key={mode} checked={value === mode} onSelect={() => { picked.current = true; onChange(mode); }}>{(() => { const Icon = modes[mode].Icon; return <><Icon className="mr-2 h-3.5 w-3.5" aria-hidden />{modes[mode].label}</>; })()}</DropdownMenuCheckboxItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

// The main slot in a neuron.config shell. Three views like the standalone editor:
// reading (default), live editor (double-click to enter), and split source+preview.
/** The explorer, given the shared state. Two callers, one spelling. */
function ExplorerPane({ explorer }: { explorer: ExplorerState }) {
  return (
    <WorkspaceExplorer
      readOnly={explorer.readOnly}
      repositoryName={explorer.repositoryName}
      paths={explorer.paths}
      otherFiles={explorer.otherFiles}
      fileInfo={explorer.fileInfo}
      skipped={explorer.skipped}
      truncated={explorer.truncated}
      onReveal={explorer.reveal}
      folder={explorer.folder}
      onNavigate={explorer.navigate}
      onOpenFile={explorer.openFile}
      recents={explorer.recents}
      onClearRecents={explorer.clearRecents}
      folders={explorer.folders}
      notesData={explorer.notesData}
      onCreateNote={explorer.createNote}
      onCreateFolder={explorer.createFolder}
      onOpenToSide={explorer.openToSide}
      onFileAction={explorer.fileAction}
      onMoveInto={explorer.moveInto}
    />
  );
}

function EditorPanel({ surface }: PanelContext) {
  const { selectedNote, noteContent, onChangeNote, colorScheme } = surface;
  const [modes, setModes] = useState<Record<string, EditMode>>({});
  const explorer = useExplorer();
  const wikiIndex = useWikiIndex(surface.notesData);
  // App renders the slot in the same commit, so it is found after mount; a
  // layout that places the editor where no tab row exists keeps its own row.
  const [modeSlot, setModeSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setModeSlot(document.getElementById(EDITOR_MODE_SLOT)); }, [selectedNote]);
  // A search hit opening the note at a line, when a source editor shows it; the preview takes it otherwise.
  const source = useRef<ReactCodeMirrorRef>(null);
  useReveal(selectedNote, (line) => cursorToLine(source.current?.view, line));

  const isNote = !!selectedNote && /\.(md|mdx)$/.test(selectedNote);
  // Plain-text workspace files -- .neuron/layout.json above all -- are editable
  // too. They have no Markdown to preview, so they open straight in the source
  // editor rather than being turned away as "not a note".
  const isText = !!selectedNote && /\.(json|css|txt|ya?ml)$/i.test(selectedNote);

  // Home wins over the open note here as well as in the plain shell, or
  // clicking the workspace title while a note is open would appear to do
  // nothing at all in a workspace that has a layout.
  if (explorer?.atHome) return <ExplorerPane explorer={explorer} />;

  if (!selectedNote || (!isNote && !isText) || noteContent === undefined || !onChangeNote) {
    // An empty editor panel is the workspace explorer, the same as an empty
    // editor pane in the plain shell. Shared state, so navigating here and
    // returning through the other lands in the same folder.
    if (explorer && !selectedNote) return <ExplorerPane explorer={explorer} />;
    return <div className="grid h-full place-items-center px-6 text-center text-xs text-[var(--ink-muted)]">Select a note from the sidebar or graph to edit it here.</div>;
  }

  if (noteContent === TOO_LARGE_TO_OPEN) return <TooLargeMessage />;

  if (isText) {
    return (
      <div className="flex h-full flex-col">
        <div className="min-h-0 flex-1">
          <Editor ref={source} value={noteContent} onChange={onChangeNote} readOnly={surface.readOnly} colorScheme={colorScheme ?? 'dark'} />
        </div>
      </div>
    );
  }

  const requestedMode = modes[selectedNote] ?? explorer?.editorModes[selectedNote] ?? 'reading';
  const mode = surface.readOnly && requestedMode === 'live' ? 'reading' : requestedMode;
  const setMode = (next: EditMode) => setModes((prev) => ({ ...prev, [selectedNote]: next }));
  const scheme = colorScheme ?? 'dark';
  // Wiki-links need the note list and a way to open one. Both already arrive
  // on the surface props; nothing new has to be plumbed.
  const openNote = surface.onSelectNote;

  const modeSwitch = <ViewModeSelect value={mode} onChange={setMode} />;

  return (
    <div className="flex h-full flex-col">
      {modeSlot?.isConnected
        ? createPortal(modeSwitch, modeSlot)
        : <div className="flex items-center border-b border-[var(--divider)] px-2 py-1.5">{modeSwitch}</div>}
      <div className="min-h-0 flex-1">
        {mode === 'reading' && (
          <div className="h-full overflow-auto" onDoubleClick={() => { if (!surface.readOnly) setMode('live'); }}>
            <MDXPreview mdxContent={noteContent} onToggleTask={surface.readOnly ? undefined : (line, checked) => { const next = toggleTaskLine(noteContent, line, checked); if (next !== null) onChangeNote(next); }} onLineClick={() => undefined} wikiIndex={wikiIndex} notesData={surface.notesData} notePath={selectedNote} onWikiLinkClick={openNote} />
          </div>
        )}
        {mode === 'live' && <MDXPreview key={selectedNote} editable mdxContent={noteContent} onChangeSource={onChangeNote} colorScheme={scheme} wikiIndex={wikiIndex} notesData={surface.notesData} notePath={selectedNote} onWikiLinkClick={openNote}
          onToggleTask={(line, checked) => { const next = toggleTaskLine(noteContent, line, checked); if (next !== null) onChangeNote(next); }}
          onRequestRawMode={() => setMode('split')} tagSuggestions={surface.tagSuggestions}
          removeEmptyFrontmatter={surface.removeEmptyFrontmatter} defaultPropertiesCollapsed={surface.defaultPropertiesCollapsed} />}
        {mode === 'split' && (
          <div className="flex h-full divide-x divide-[var(--divider)]">
            <div className="min-w-0 flex-1"><WikiCompletionContext.Provider value={{ index: wikiIndex, from: selectedNote }}><Editor ref={source} value={noteContent} onChange={onChangeNote} readOnly={surface.readOnly} colorScheme={scheme} notePath={selectedNote} /></WikiCompletionContext.Provider></div>
            <div className="min-w-0 flex-1 overflow-auto"><MDXPreview mdxContent={noteContent} onToggleTask={surface.readOnly ? undefined : (line, checked) => { const next = toggleTaskLine(noteContent, line, checked); if (next !== null) onChangeNote(next); }} onLineClick={() => undefined} wikiIndex={wikiIndex} notesData={surface.notesData} notePath={selectedNote} onWikiLinkClick={openNote} revealLines={false} /></div>
          </div>
        )}
      </div>
    </div>
  );
}

function TreePanel({ surface }: PanelContext) {
  return (
    <div className="h-full overflow-auto border-r border-[var(--divider)] bg-[var(--surface)] p-2">
      {surface.notesData.map((note) => (
        <button
          key={note.path}
          type="button"
          className="interactive block w-full truncate rounded px-2 py-1.5 text-left font-sans text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
          onClick={() => surface.onSelectNote(note.path)}
        >
          {note.path}
        </button>
      ))}
    </div>
  );
}


function PreviewPanel({ spec, surface }: PanelContext) {
  const path = typeof spec.path === 'string' ? spec.path : surface.selectedNote;
  const note = surface.notesData.find((item) => item.path === path);
  const wikiIndex = useWikiIndex(surface.notesData);
  return <MDXPreview mdxContent={note?.content ?? ''} onLineClick={() => undefined} wikiIndex={wikiIndex} notesData={surface.notesData} notePath={path} onWikiLinkClick={surface.onSelectNote} />;
}

registerPanel('editor', EditorPanel);
registerPanel('tree', TreePanel);
registerPanel('graph', GraphPanel);
registerPanel('preview', PreviewPanel);
registerPanel('note', PreviewPanel);

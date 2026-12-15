import { useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, ChevronDown, ChevronRight, ChevronsDownUp, FileText, FilePlus2, FolderClosed, FolderOpen, FolderPlus, Plus, RefreshCw, Search, Table2, Trash2, X } from 'lucide-react';
import ActivityRail, { type SidebarMode } from './ActivityRail';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../components/ui/context-menu';
import OtherFileIcon from './OtherFileIcon';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { SIDEBAR_MIME } from '../lib/layout';
import { cn } from '../lib/utils';
import { searchNotes, type SearchHit } from '../features/search/search';
import { useTextSearch } from '../features/search/use-text-search';
import { fileKind, isListedFile } from '../../shared/file-kinds';
import { isConflictCopy } from '../../shared/sync-status';
import type { FileAction } from './FileActionDialog';
import { isPublishable } from '../features/publish/mark';

type View = 'notes' | 'gallery';

interface SidebarProps {
  readOnly?: boolean;
  workspaceMenu: React.ReactNode;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelectMode: (mode: SidebarMode) => void;
  sidebarSide: 'left' | 'right';
  onMoveSidebar: (side: 'left' | 'right') => void;
  notes: string[];
  /** Note bodies, so search can look inside them and not only at filenames. */
  notesData?: { path: string; content: string }[];
  selectedNote: string | null;
  onSelectNote: (note: string) => void;
  /** Open as a tab that stays. A double click's first click has already opened the preview. */
  onKeepNote?: (note: string) => void;
  onDeleteNote: (note: string) => Promise<boolean>;
  onRequestCreate: (section?: string) => void;
  onRequestCreateFolder: () => void;
  onRequestCreateKind: (kind: 'database' | 'canvas' | 'board' | 'table') => void;
  onRefresh: () => Promise<void>;
  view: View;
  mode: SidebarMode;
  repositoryName: string;
  folders: string[];
  /** Files Neuron does not open: listed, selectable, never opened. */
  otherFiles: string[];
  /** Images, video, audio and text outside the note listing: they open in views of their own. */
  openFiles?: string[];
  /** The text files among them (JSON, YAML, logs, code): search reads these when it runs. */
  textFiles?: string[];
  /** Size on disk, from the listing, when known: a text file past 5 MB is searched by its start. */
  fileSize?: (path: string) => number | undefined;
  /** Open a search hit with the cursor on the line it matched. */
  onOpenAt?: (path: string, line: number) => void;
  onReveal: (path: string) => void;
  revealedFolder: string | null;
  /** Rename (F2) or Move to… a file or folder. */
  onFileAction?: (action: FileAction) => void;
  /** A file or folder dropped onto a folder ('' for the root). */
  onMoveInto?: (path: string, folder: string) => void;
}

/** What a dragged tree row carries: the path, and whether it is a folder. */
export const PATH_MIME = 'application/x-neuron-path';

/** Dragging rows and dropping them on folders, shared by the sidebar and the explorer. */
export function dragPath(path: string, folder: boolean) {
  return {
    draggable: true,
    onDragStart: (event: React.DragEvent) => {
      event.dataTransfer.setData(PATH_MIME, JSON.stringify({ path, folder }));
      event.dataTransfer.effectAllowed = folder ? 'move' : 'copyMove';
      event.stopPropagation();
    },
  };
}
export function dropOnFolder(folder: string, onMoveInto: ((path: string, folder: string) => void) | undefined) {
  if (!onMoveInto) return {};
  return {
    'data-drop-folder': folder,
    onDragOver: (event: React.DragEvent) => {
      if (!event.dataTransfer.types.includes(PATH_MIME)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    onDrop: (event: React.DragEvent) => {
      const raw = event.dataTransfer.getData(PATH_MIME);
      if (!raw) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        const { path } = JSON.parse(raw) as { path?: unknown };
        if (typeof path === 'string' && path !== folder) onMoveInto(path, folder);
      } catch { /* not ours */ }
    },
  };
}

interface TreeNode {
  name: string;
  path: string;
  folders: Map<string, TreeNode>;
  files: { name: string; path: string; other?: boolean }[];
}

function sortTree(node: TreeNode): TreeNode {
  node.files.sort((a, b) => a.name.localeCompare(b.name));
  if (node.folders.size > 1) {
    const entries = [...node.folders.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
    node.folders = new Map(entries);
  }
  for (const child of node.folders.values()) sortTree(child);
  return node;
}

function buildTree(paths: string[], other: ReadonlySet<string> = new Set()): TreeNode {
  const root: TreeNode = { name: '', path: '', folders: new Map(), files: [] };
  for (const full of paths) {
    const segments = full.split('/');
    const fileName = segments.pop() as string;
    let node = root;
    let prefix = '';
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      if (!node.folders.has(segment)) {
        node.folders.set(segment, { name: segment, path: prefix, folders: new Map(), files: [] });
      }
      node = node.folders.get(segment) as TreeNode;
    }
    if (fileName) node.files.push({ name: fileName, path: full, other: other.has(full) });
  }
  return sortTree(root);
}

const NONE: string[] = [];
const noSize = () => undefined;

function allFolderPaths(node: TreeNode, out: string[] = []): string[] {
  for (const child of node.folders.values()) {
    out.push(child.path);
    allFolderPaths(child, out);
  }
  return out;
}

function ToolbarButton({ label, onClick, busy, disabled, children }: { label: string; onClick: () => void; busy?: boolean; disabled?: boolean; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button disabled={disabled}
          type="button"
          aria-label={label}
          aria-busy={busy}
          onClick={onClick}
          className="interactive grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-hover)]"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function SplitFileName({ name }: { name: string }) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return <span className="truncate font-sans text-[12px]">{name}</span>;
  return (
    <span className="truncate font-sans text-[12px]">
      {name.slice(0, dot)}
      <span className="text-[var(--ink-muted)]">{name.slice(dot)}</span>
    </span>
  );
}

export default function Sidebar(props: SidebarProps) {
  const dragHandle = (
    <button aria-label="Move sidebar" title={props.sidebarSide === 'left' ? 'Move sidebar to the right' : 'Move sidebar to the left'}
      draggable className="interactive grid h-7 w-7 shrink-0 cursor-grab place-items-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)]"
      onClick={() => props.onMoveSidebar(props.sidebarSide === 'left' ? 'right' : 'left')}
      onDragStart={(event) => { event.dataTransfer.setData(SIDEBAR_MIME, 'sidebar'); event.dataTransfer.effectAllowed = 'move'; }}>
      <GripVertical className="h-4 w-4" />
    </button>
  );
  const { notes, notesData, selectedNote, onSelectNote, onDeleteNote, onRequestCreate, onRequestCreateFolder, onRefresh, view, mode, repositoryName } = props;
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // Folders start collapsed by default — collapse them all when a workspace's
  // explorer tree first populates (and again after switching workspaces). Search
  // mode overrides this per-folder below so matches stay visible.
  const collapsedForRepo = useRef<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deletingNote, setDeletingNote] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [conflictsOnly, setConflictsOnly] = useState(false);
  // A new file takes focus itself (a new table opens with its first cell
  // focused). The menu handing focus back to its button once it has finished
  // closing would take the first keystrokes typed into it.
  const keepFocus = useRef(false);
  const createKind = (kind: 'database' | 'canvas' | 'board' | 'table') => { keepFocus.current = true; props.onRequestCreateKind(kind); };

  // The search box only filters in search mode; the explorer always shows all.
  const query = mode === 'search' ? search.trim() : '';

  // Ranked over names AND bodies. This used to be a substring test against the
  // path, so a word you knew you had written was unfindable unless it happened
  // to be in the filename.
  // Text files are read for the search only while it is open, and only once
  // something has been typed: see useTextSearch.
  const textFiles = useTextSearch(mode === 'search', !!query, props.textFiles ?? NONE, props.fileSize ?? noSize);
  const hits = useMemo(
    () => (query ? searchNotes([...(notesData ?? notes.map((path) => ({ path, content: '' }))), ...textFiles], query) : []),
    [notesData, notes, textFiles, query],
  );
  const searched = (notesData?.length ?? notes.length) + textFiles.length;
  const openHit = (hit: SearchHit, line?: number) => {
    const at = line ?? hit.matches[0]?.line;
    if (at !== undefined && props.onOpenAt) props.onOpenAt(hit.path, at);
    else onSelectNote(hit.path);
  };
  const filtered = useMemo(() => {
    const base = query ? hits.map((hit) => hit.path) : notes;
    return conflictsOnly ? base.filter(isConflictCopy) : base;
  }, [hits, notes, query, conflictsOnly]);
  const otherFiles = query ? NONE : conflictsOnly ? props.otherFiles.filter(isConflictCopy) : props.otherFiles;
  const openFiles = query ? NONE : conflictsOnly ? (props.openFiles ?? NONE).filter(isConflictCopy) : (props.openFiles ?? NONE);
  const tree = useMemo(
    () => buildTree([...filtered, ...openFiles, ...otherFiles, ...(conflictsOnly ? NONE : props.folders.map(path => path + '/'))], new Set(otherFiles)),
    [filtered, openFiles, otherFiles, props.folders, conflictsOnly],
  );
  const openSet = useMemo(() => new Set(openFiles), [openFiles]);
  // An other file is selected here only: it has no tab to be the open one.
  const [selectedOther, setSelectedOther] = useState<string | null>(null);
  useEffect(() => setSelectedOther(null), [selectedNote]);

  useEffect(() => {
    if (collapsedForRepo.current === repositoryName || tree.folders.size === 0) return;
    collapsedForRepo.current = repositoryName;
    setCollapsed(new Set(allFolderPaths(tree)));
  }, [tree, repositoryName]);

  useEffect(() => {
    if (!props.revealedFolder) return;
    setCollapsed(previous => {
      const next = new Set(previous);
      next.delete(props.revealedFolder!);
      return next;
    });
    requestAnimationFrame(() => document.querySelector('[data-revealed-folder="true"]')?.scrollIntoView({ block: 'nearest' }));
  }, [props.revealedFolder]);

  const toggleFolder = (path: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(path) ? next.delete(path) : next.add(path);
      return next;
    });

  const collapseAll = () => setCollapsed(new Set(allFolderPaths(tree)));

  const refresh = async () => {
    setRefreshing(true);
    try { await onRefresh(); } finally { setRefreshing(false); }
  };

  const handleDelete = async (note: string) => {
    if (props.readOnly) return;
    setDeletingNote(note);
    const ok = await onDeleteNote(note);
    setDeletingNote(null);
    if (ok) setPendingDelete(null);
  };

  const renderOther = (file: { name: string; path: string }, depth: number) => {
    const isSelected = selectedOther === file.path;
    return (
      <ContextMenu key={file.path}>
        <ContextMenuTrigger asChild>
          <div className="note-row group interactive mb-0.5 flex items-center gap-2 pr-2" data-selected={isSelected} data-other-file={file.path} style={{ paddingLeft: `${8 + depth * 14}px` }}>
            <button aria-pressed={isSelected} title={`${file.name} (Neuron does not open this kind of file)`} className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-[var(--ink-muted)]" onClick={() => { setSelectedOther(file.path); setPendingDelete(null); }}>
              <OtherFileIcon path={file.path} className="h-3.5 w-3.5 shrink-0" />
              <SplitFileName name={file.name} />
            </button>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => props.onReveal(file.path)}>Show in folder</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  const renderFile = (file: { name: string; path: string; other?: boolean }, depth: number) => {
    if (file.other) return renderOther(file, depth);
    const isSelected = selectedNote === file.path && view === 'notes' && !selectedOther;
    const isConfirming = pendingDelete === file.path;
    const row = (
      <div key={file.path} className="note-row group interactive mb-0.5 flex items-center gap-2 pr-2" data-selected={isSelected} data-tree-file={file.path} style={{ paddingLeft: `${8 + depth * 14}px` }}
        {...(props.onMoveInto ? dragPath(file.path, false) : {})}>
        <button aria-current={isSelected ? 'page' : undefined} className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left" onClick={() => { onSelectNote(file.path); setSelectedOther(null); setPendingDelete(null); }} onDoubleClick={() => props.onKeepNote?.(file.path)}
          onKeyDown={(event) => { if (event.key === 'F2' && props.onFileAction) { event.preventDefault(); props.onFileAction({ kind: 'rename', path: file.path, folder: false }); } }}>
          {openSet.has(file.path) || !/\.(md|mdx|csv)$/i.test(file.name)
            ? <OtherFileIcon path={file.path} className={cn('h-3.5 w-3.5 shrink-0', isSelected ? 'text-[var(--ink)]' : 'text-[var(--ink-muted)]')} />
            : /\.csv$/i.test(file.name)
            ? <Table2 className={cn('h-3.5 w-3.5 shrink-0', isSelected ? 'text-[var(--ink)]' : 'text-[var(--ink-muted)]')} />
            : <FileText className={cn('h-3.5 w-3.5 shrink-0', isSelected ? 'text-[var(--ink)]' : 'text-[var(--ink-muted)]')} />}
          <SplitFileName name={file.name} />
        </button>
        {isConfirming ? (
          <button aria-busy={deletingNote === file.path} disabled={deletingNote === file.path} className="interactive min-h-[28px] rounded px-1.5 py-1 text-[10px] font-semibold text-[var(--danger)] hover:bg-[var(--danger-surface)]" onClick={() => handleDelete(file.path)}>
            {deletingNote === file.path ? 'Deleting…' : 'Delete'}
          </button>
        ) : (
          <button disabled={props.readOnly} aria-label={`Delete ${file.name}`} title="Delete note" className="interactive grid h-7 w-7 place-items-center rounded text-[var(--ink-muted)] opacity-0 hover:bg-[var(--danger-surface)] hover:text-[var(--danger)] group-focus-within:opacity-100 group-hover:opacity-100" onClick={() => setPendingDelete(file.path)}>
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    );
    return props.onFileAction ? withFileMenu(row, file.path, false) : row;
  };

  // Rename and Move to… on a row's context menu, for files and folders alike.
  const withFileMenu = (row: React.ReactElement, path: string, folder: boolean) => (
    <ContextMenu key={path}>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => props.onFileAction?.({ kind: 'rename', path, folder })}>Rename<span className="ml-auto pl-4 text-[10px] text-[var(--ink-muted)]">F2</span></ContextMenuItem>
        <ContextMenuItem onSelect={() => props.onFileAction?.({ kind: 'move', path, folder })}>Move to…</ContextMenuItem>
        <ContextMenuItem onSelect={() => props.onReveal(path)}>Show in folder</ContextMenuItem>
        {(folder || isPublishable(path)) && <ContextMenuItem onSelect={() => props.onFileAction?.({ kind: 'publish', path, folder })}>Publish…</ContextMenuItem>}
      </ContextMenuContent>
    </ContextMenu>
  );

  const renderFolder = (node: TreeNode, depth: number): React.ReactNode => {
    // Search mode force-opens every folder so matches aren't hidden inside a
    // collapsed folder; the explorer respects the collapsed set (default: all).
    const isOpen = mode === 'search' || conflictsOnly ? true : !collapsed.has(node.path);
    return (
      <div key={node.path} data-revealed-folder={node.path === props.revealedFolder}>
        {(() => { const row = (
        <div className="note-row group interactive mb-0.5 flex items-center gap-1.5 pr-2" data-tree-folder={node.path} style={{ paddingLeft: `${8 + depth * 14}px` }}
          {...(props.onMoveInto ? dragPath(node.path, true) : {})} {...dropOnFolder(node.path, props.onMoveInto)}>
          <button aria-expanded={isOpen} className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left" onClick={() => toggleFolder(node.path)}
            onKeyDown={(event) => { if (event.key === 'F2' && props.onFileAction) { event.preventDefault(); props.onFileAction({ kind: 'rename', path: node.path, folder: true }); } }}>
            <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform', isOpen && 'rotate-90')} />
            {isOpen ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--ink)]" /> : <FolderClosed className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />}
            <span className="truncate text-[12px] font-medium">{node.name}</span>
          </button>
          <button disabled={props.readOnly} aria-label={`New note in ${node.name}`} title="New note in section" className="interactive grid h-7 w-7 place-items-center rounded text-[var(--ink-muted)] opacity-0 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] group-hover:opacity-100" onClick={() => onRequestCreate(node.path)}>
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        ); return props.onFileAction ? withFileMenu(row, node.path, true) : row; })()}
        {isOpen && (
          <div className="tree-children" style={{ "--tree-guide-left": `${15 + depth * 14}px` } as React.CSSProperties}>
            {[...node.folders.values()].map((child) => renderFolder(child, depth + 1))}
            {node.files.map((file) => renderFile(file, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const noteTree = (
    <div data-sidebar-tree className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3" {...dropOnFolder('', props.onMoveInto)}>
      {[...tree.folders.values()].map((child) => renderFolder(child, 0))}
      {tree.files.map((file) => renderFile(file, 0))}
      {filtered.length === 0 && openFiles.length === 0 && otherFiles.length === 0 && (conflictsOnly || props.folders.length === 0) && <div className="px-2 py-8 text-center text-xs leading-5 text-[var(--ink-muted)]">{conflictsOnly ? 'No conflict copies.' : query ? 'No notes match your search.' : 'No notes yet. Create one to start writing.'}</div>}
    </div>
  );

  return (
    <aside aria-label="Workspace sidebar" data-sidebar-collapsed={props.collapsed} className="nav-surface flex h-full w-full shrink-0 select-none flex-col">
      <ActivityRail view={view} sidebarMode={mode} sidebarOpen collapsed={props.collapsed} onToggleCollapsed={props.onToggleCollapsed} onSelectMode={props.onSelectMode} dragHandle={dragHandle} workspaceMenu={props.workspaceMenu} sidebarSide={props.sidebarSide}>
      {mode === 'files' && (
        <section aria-label="Explorer" className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-7 shrink-0 items-center justify-between px-2">
            <span className="text-xs text-[var(--ink-muted)]">Files</span>
            <div className="flex shrink-0 items-center gap-0.5">
              <div className="flex items-center">
                <ToolbarButton disabled={props.readOnly} label="New note" onClick={() => onRequestCreate()}><FilePlus2 className="h-3.5 w-3.5" /></ToolbarButton>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button disabled={props.readOnly} type="button" aria-label="New…" title="New…" className="interactive -ml-0.5 grid h-6 w-4 shrink-0 place-items-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-hover)]">
                      <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onCloseAutoFocus={(event) => { if (keepFocus.current) { keepFocus.current = false; event.preventDefault(); } }}>
                    <DropdownMenuItem onSelect={() => onRequestCreate()}>Note</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => createKind('database')}>Database</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => createKind('canvas')}>Canvas</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => createKind('board')}>Board</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => createKind('table')}>Table</DropdownMenuItem>
                    <DropdownMenuItem onSelect={onRequestCreateFolder}>Folder</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <ToolbarButton disabled={props.readOnly} label="New section" onClick={onRequestCreateFolder}><FolderPlus className="h-3.5 w-3.5" /></ToolbarButton>
              <ToolbarButton label="Refresh explorer" busy={refreshing} onClick={() => void refresh()}>
                <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              </ToolbarButton>
              <ToolbarButton label="Collapse sections" onClick={collapseAll}><ChevronsDownUp className="h-3.5 w-3.5" /></ToolbarButton>
              <button type="button" aria-pressed={conflictsOnly} title="Show only conflict copies" onClick={() => setConflictsOnly((v) => !v)}
                className={cn('interactive ml-0.5 rounded px-1.5 py-0.5 text-[11px]', conflictsOnly ? 'bg-[var(--surface-hover)] font-medium text-[var(--warning)]' : 'text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]')}>
                Conflicts
              </button>
            </div>
          </div>
          {noteTree}
        </section>
      )}

      {mode === 'search' && (
        <section aria-label="Search notes" className="flex min-h-0 flex-1 flex-col">
          <div className="p-3">
            <button type="button" className="interactive mb-2 text-xs text-[var(--ink-secondary)]" onClick={() => props.onSelectMode('files')}>Back to files</button>
            <label className="relative block">
              <span className="sr-only">Search notes</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <input autoFocus className="field py-1.5 pl-8 pr-8 text-xs" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search notes" />
              {search && <button aria-label="Clear search" className="tool-button interactive absolute right-1 top-1/2 -translate-y-1/2" onClick={() => setSearch('')}><X className="h-3.5 w-3.5" /></button>}
            </label>
            <p className="mt-1.5 px-0.5 text-[11px] text-[var(--ink-muted)]">{query ? `${filtered.length} of ${searched} files` : `${notes.length} notes`}</p>
          </div>
          {query ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
              {hits.map((hit) => (
                <button
                  key={hit.path}
                  data-search-hit={hit.path}
                  // A click on one of the lines opens the file at that line; elsewhere, at the first.
                  onClick={(event) => {
                    const line = (event.target as HTMLElement).closest<HTMLElement>('[data-hit-line]')?.dataset.hitLine;
                    openHit(hit, line ? Number(line) : undefined);
                  }}
                  onDoubleClick={() => props.onKeepNote?.(hit.path)}
                  className={cn(
                    'interactive block w-full rounded px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]',
                    selectedNote === hit.path && 'bg-[var(--surface-hover)]',
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    {fileKind(hit.path) === 'text' || !isListedFile(hit.path) || !/\.(md|mdx|csv)$/i.test(hit.path)
                      ? <OtherFileIcon path={hit.path} aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                      : /\.csv$/i.test(hit.path)
                      ? <Table2 aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                      : <FileText aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />}
                    <span className="truncate text-xs font-medium text-[var(--ink)]">{hit.path}</span>
                  </div>
                  {/* The line that matched, so a body hit does not look like a
                      filename hit with nothing behind it. */}
                  {hit.matches.map((match) => (
                    <div key={match.line} data-hit-line={match.line} className="mt-0.5 flex gap-1.5 rounded pl-5 hover:bg-[var(--surface)]">
                      <span className="shrink-0 font-sans text-[10px] tabular-nums text-[var(--ink-muted)]">{match.line}</span>
                      <span className="truncate font-sans text-[10px] leading-4 text-[var(--ink-secondary)]">{match.text}</span>
                    </div>
                  ))}
                  {hit.truncated && <div data-search-truncated className="mt-0.5 pl-5 font-sans text-[10px] leading-4 text-[var(--ink-muted)]">Only the first 5 MB of this file was searched.</div>}
                </button>
              ))}
              {hits.length === 0 && (
                <div className="px-2 py-8 text-center text-xs leading-5 text-[var(--ink-muted)]">No notes match your search.</div>
              )}
            </div>
          ) : noteTree}
        </section>
      )}

      </ActivityRail>
    </aside>
  );
}

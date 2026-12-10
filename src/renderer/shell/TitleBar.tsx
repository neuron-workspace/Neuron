import React, { useEffect, useState } from 'react';
import { usePlugins } from '../plugins/host';
import {
  Sparkles, PanelRight, PanelBottom, PanelsTopLeft, Search,
  FolderGit2, ChevronDown, FolderOpen, FolderPlus, Cloud, Focus, RotateCcw, Settings2, Settings, Blocks, Network, Share2, SlidersHorizontal, X } from 'lucide-react';
import type { RecentWorkspace, RepositoryInfo } from '../electron.d';
import type { WorkbenchLayout } from '../lib/layout';
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuCheckboxItem,
} from '../components/ui/dropdown-menu';
import WorkspaceTemplatesDialog from '../features/workspace/WorkspaceTemplatesDialog';
import { useWorkspaceTemplates } from '../features/workspace/useWorkspaceTemplates';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { cn } from '../lib/utils';
import { isMac, platform } from '../lib/platform';
import { formatChord } from '../features/editor/keybindings';
import { parentFolder, sharedName } from '../features/workspace/workspace-names';
import { useWorkspaceActions } from '../features/workspace/workspace-actions';
import ShareWorkspaceDialog from '../features/workspace/ShareWorkspaceDialog';

interface TitleBarProps {
  /** Saved-layouts control, rendered at the right of the bar. */
  layoutSwitcher?: React.ReactNode;
  repository: RepositoryInfo | null;
  recents: RecentWorkspace[];
  activeNote: string | null;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
  graphOpen: boolean;
  bottomPanelOpen: boolean;
  onToggleSidebar: () => void;
  onTogglePanelDock: () => void;
  onToggleGraph: () => void;
  onToggleBottomPanel: () => void;
  onManageWorkspaces: () => void;
  onOpenWorkspaceSettings: () => void;
  onOpenCommandPalette: () => void;
  onOpenSettings: () => void;
  onOpenPlugins: () => void;
  onSwitchRepo: (dir: string) => void;
  /** Read the recent list again (after one is removed from it). */
  onReloadRecents: () => void;
  onOpenRepo: () => void;
  onCreateRepo: () => void;
  layout: WorkbenchLayout;
  onLayoutChange: (patch: Partial<WorkbenchLayout>) => void;
  onResetLayout: () => void;
}

function IconButton({ label, text, active, onClick, children }: { label: string; text?: string; active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          aria-label={label}
          aria-pressed={active}
          className={cn(
            'titlebar-no-drag interactive flex h-7 items-center justify-center gap-1 rounded-md px-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
            active && 'bg-[var(--surface-hover)] text-[var(--ink)]',
          )}
        >
          {children}{text && <span>{text}</span>}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

// Two different folders with the same name need their location to tell them
// apart; the palette lists workspaces too, so the rule lives in one place.
export { parentFolder, sharedName };

/**
 * The switcher's recent workspaces. One whose folder is not found gets a
 * "Remove from list" item, through the same removal the welcome page uses
 * (useWorkspaceActions). Only the list entry goes; nothing on disk is touched.
 */
export function RecentWorkspaceItems({ recents, onSwitch, onReload }: { recents: RecentWorkspace[]; onSwitch: (dir: string) => void; onReload: () => void }) {
  const actions = useWorkspaceActions(onReload);
  return <>{recents.map((repo) => (
    <React.Fragment key={repo.path}>
      <DropdownMenuItem title={repo.path} data-missing={repo.missing || undefined}
        className={cn(repo.missing && 'text-[var(--ink-muted)]')} onClick={() => onSwitch(repo.path)}>
        <FolderGit2 className="h-4 w-4" />
        <span className="truncate">{repo.name}</span>
        {sharedName(recents, repo) && <span className="truncate text-[11px] text-[var(--ink-muted)]">{parentFolder(repo.path)}</span>}
        {repo.missing
          ? <span className="ml-auto shrink-0 pl-3 text-[11px] text-[var(--ink-muted)]">Folder not found</span>
          : repo.cloud && <Cloud className="ml-auto h-3 w-3 text-[var(--ink-muted)]" />}
      </DropdownMenuItem>
      {repo.missing && (
        <DropdownMenuItem data-remove-missing={repo.path} aria-label={`Remove ${repo.name} from list`}
          className="pl-8 text-[12px] text-[var(--ink-secondary)]" onSelect={() => void actions.remove(repo.path)}>
          <X className="h-3.5 w-3.5" /> Remove from list
        </DropdownMenuItem>
      )}
    </React.Fragment>
  ))}</>;
}

export function WorkspaceDropdown(props: Pick<TitleBarProps, 'repository' | 'recents' | 'onOpenRepo' | 'onCreateRepo' | 'onSwitchRepo' | 'onReloadRecents' | 'onOpenWorkspaceSettings' | 'onManageWorkspaces'>) {
  const { repository, recents } = props;
  const workspaceTemplates = useWorkspaceTemplates();
  const { templates } = workspaceTemplates;
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  return (
    <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button aria-label="Workspace menu" className="interactive flex min-h-[var(--control-sm)] min-w-0 w-full items-center gap-1.5 rounded-md [corner-shape:squircle] px-2 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              <span className="max-w-[160px] truncate text-xs font-medium">{repository?.name ?? 'No workspace'}</span>
              {repository?.cloud && <Cloud className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />}
              <ChevronDown className="ml-auto h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Workspace</DropdownMenuLabel>
            <DropdownMenuItem onClick={props.onOpenRepo}><FolderOpen className="h-4 w-4" /> Open folder…</DropdownMenuItem>
            <DropdownMenuItem onClick={props.onCreateRepo}><FolderPlus className="h-4 w-4" /> Create workspace…</DropdownMenuItem>
            {templates.length > 0 && (
              <DropdownMenuItem onSelect={() => setTemplatesOpen(true)}><Sparkles className="h-4 w-4" /> New workspace from template…</DropdownMenuItem>
            )}
            {recents.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Recent</DropdownMenuLabel>
                <RecentWorkspaceItems recents={recents} onSwitch={props.onSwitchRepo} onReload={props.onReloadRecents} />
              </>
            )}
            <DropdownMenuSeparator />
            {repository && <DropdownMenuItem onSelect={() => setShareOpen(true)}><Share2 className="h-4 w-4" /> Share…</DropdownMenuItem>}
            {repository && <DropdownMenuItem onClick={props.onOpenWorkspaceSettings}><SlidersHorizontal className="h-4 w-4" /> Workspace settings…</DropdownMenuItem>}
            <DropdownMenuItem onClick={props.onManageWorkspaces}><Settings2 className="h-4 w-4" /> Manage workspaces…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {shareOpen && repository && <ShareWorkspaceDialog key={repository.path} repository={repository} onClose={() => setShareOpen(false)} />}
        <WorkspaceTemplatesDialog open={templatesOpen} onOpenChange={setTemplatesOpen} {...workspaceTemplates} />
    </>
  );
}

export default function TitleBar(props: TitleBarProps) {
  const { plugins, isEnabled, workspace, ready } = usePlugins();
  // Scope native overlay safe areas and macOS typography to the host.
  useEffect(() => {
    document.body.classList.add(`platform-${platform}`);
  }, []);

  // Only clicks arrive here. The macOS menu shows Cmd+F and Cmd+K without
  // registering them, so those keystrokes still reach CodeMirror's find and the
  // renderer's own chord dispatcher exactly as they did before.
  useEffect(() => {
    return window.electronAPI?.windowControls.onMenuCommand((command) => {
      if (command === 'palette') props.onOpenCommandPalette();
      else if (command === 'settings') props.onOpenSettings();
      else if (command === 'find') {
        // Find belongs to whichever editor has focus, so hand it the keystroke
        // rather than reaching into its internals from out here.
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true }),
        );
      }
    });
  }, [props.onOpenCommandPalette, props.onOpenSettings]);

  useEffect(() => {
    const apply = (state: { fullScreen: boolean }) => {
      document.body.classList.toggle('window-fullscreen', state.fullScreen);
    };
    // A state event takes precedence over the initial IPC snapshot.
    let awaitingInitialState = true;
    const unsubscribe = window.electronAPI?.windowControls.onChromeStateChanged((state) => {
      awaitingInitialState = false;
      apply(state);
    });
    void window.electronAPI?.windowControls.chromeState().then((state) => {
      if (awaitingInitialState) apply(state);
    });
    return () => {
      awaitingInitialState = false;
      unsubscribe?.();
    };
  }, []);

  return (
    <header
      className={cn(
        'titlebar flex items-center justify-between gap-3 pr-0',
        // Keep toolbar actions clear of macOS traffic lights.
        isMac ? 'pl-[78px]' : 'pl-2',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-0.5">
        <IconButton text="Workspaces" label="Workspaces" onClick={props.onManageWorkspaces}><FolderGit2 className="h-4 w-4" /></IconButton>
        {workspace && ready && plugins.some((plugin) => isEnabled(plugin.id)) && <IconButton text="Plugins" label="Plugins & integrations" onClick={props.onOpenPlugins}><Blocks className="h-4 w-4" /></IconButton>}
        <IconButton text="Settings" label="Settings" onClick={props.onOpenSettings}><Settings className="h-4 w-4" /></IconButton>
      </div>

      <button aria-label="Search & commands" onClick={props.onOpenCommandPalette}
        className="titlebar-no-drag interactive flex h-8 w-[clamp(260px,38vw,560px)] shrink items-center gap-2 rounded-[10px] border border-[var(--divider)] bg-[var(--canvas)] px-2.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]">
        <Search className="h-4 w-4 shrink-0" /><span>Search and commands</span>
        <kbd className="ml-auto text-[10px]">{formatChord('mod+k')}</kbd>
      </button>
      <div className="flex min-w-0 flex-1 items-center justify-end">
        <div className="mr-1 flex items-center gap-0.5">
          <button type="button" aria-pressed={props.graphOpen} onClick={props.onToggleGraph}
            className={cn('titlebar-no-drag interactive flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]', props.graphOpen && 'bg-[var(--surface-hover)] text-[var(--ink)]')}>
            <Network className="h-4 w-4" aria-hidden="true" /> Graph
          </button>
          <IconButton label={props.rightPanelOpen ? 'Hide panel' : 'Show panel'} active={props.rightPanelOpen} onClick={props.onTogglePanelDock}>
            <PanelRight className="h-4 w-4" />
          </IconButton>
          <IconButton label={props.bottomPanelOpen ? 'Hide bottom peek' : 'Show bottom peek'} active={props.bottomPanelOpen} onClick={props.onToggleBottomPanel}>
            <PanelBottom className="h-4 w-4" />
          </IconButton>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                aria-label="Customize layout"
                title="Customize layout"
                className="titlebar-no-drag interactive grid h-7 w-7 place-items-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
              >
                <PanelsTopLeft className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Customize layout</DropdownMenuLabel>
              <DropdownMenuCheckboxItem checked={props.layout.sidebarCollapsed} onCheckedChange={(c) => props.onLayoutChange({ sidebar: true, sidebarCollapsed: !!c })}>Collapse sidebar to icons</DropdownMenuCheckboxItem>
              <DropdownMenuItem onSelect={props.onToggleSidebar}>{props.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}</DropdownMenuItem>
              <DropdownMenuCheckboxItem checked={props.layout.leftPanel} onCheckedChange={(c) => props.onLayoutChange({ leftPanel: !!c })}>Left panel</DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={props.layout.rightPanel} onCheckedChange={(c) => props.onLayoutChange({ rightPanel: !!c })}>Right panel</DropdownMenuCheckboxItem>
              <DropdownMenuItem onSelect={props.onToggleBottomPanel}>{props.bottomPanelOpen ? 'Hide bottom panel' : 'Show bottom panel'}</DropdownMenuItem>
              <DropdownMenuCheckboxItem checked={props.layout.statusBar} onCheckedChange={(c) => props.onLayoutChange({ statusBar: !!c })}>Status bar</DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => props.onLayoutChange({ zen: !props.layout.zen })}>
                <Focus className="h-4 w-4" /> {props.layout.zen ? 'Exit zen mode' : 'Zen mode'}
                <span className="ml-auto pl-4 font-mono text-[10px] text-[var(--ink-muted)]">Alt+Z</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={props.layout.sidebarSide === 'left'} onSelect={() => props.onLayoutChange({ sidebarSide: 'left' })}>Move sidebar to the left</DropdownMenuItem>
              <DropdownMenuItem disabled={props.layout.sidebarSide === 'right'} onSelect={() => props.onLayoutChange({ sidebarSide: 'right' })}>Move sidebar to the right</DropdownMenuItem>
              <DropdownMenuItem onClick={props.onResetLayout}><RotateCcw className="h-4 w-4" /> Reset layout</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div data-layout-switcher-slot className="titlebar-no-drag mr-1 flex shrink-0 items-center">{props.layoutSwitcher}</div>
      </div>
    </header>
  );
}

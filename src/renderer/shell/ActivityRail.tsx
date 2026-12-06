import * as React from 'react';
import { Blocks, FileCode2, FolderGit2, Settings, Tag, Share2, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { cn } from '../lib/utils';

type View = 'notes' | 'gallery';
export type SidebarMode = 'files' | 'search' | 'tags';
/** What the sidebar opens: Workspace settings for 'plugins', the Settings window for the others. */
export type SettingsTarget = 'plugins' | 'workspaces' | 'appearance';

interface ActivityRailProps {
  view: View;
  sidebarMode: SidebarMode;
  sidebarOpen: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  graphOpen: boolean;
  onToggleGraph: () => void;
  children: React.ReactNode;
  tagCount: number;
  sidebarSide: 'left' | 'right';
  dragHandle: React.ReactNode;
  workspaceMenu: React.ReactNode;
  /** Select the content shown below the navigation rows. */
  onSelectMode: (mode: SidebarMode) => void;
  /** Plugins opens this workspace's settings; Workspaces and Settings open the Settings window. */
  onOpenSettings: (section: SettingsTarget) => void;
}

function RailButton({ label, text, collapsed, active, badge, onClick, children }: {
  /** Left out for a row that opens another window rather than toggling something here. */
  label: string; text: string; collapsed: boolean; active?: boolean; badge?: number; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} aria-pressed={active} onClick={onClick}
          className={cn('interactive flex h-7 w-full shrink-0 items-center gap-2 rounded-md px-2 text-[13px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]',
            collapsed && 'justify-center', active && 'bg-[var(--surface-hover)] text-[var(--ink)]')}>
          {children}
          {!collapsed && <><span data-sidebar-label>{text}</span>{badge !== undefined && <span className="ml-auto text-xs text-[var(--ink-muted)]">{badge}</span>}</>}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{text}{badge !== undefined ? ' (' + badge + ')' : ''}</TooltipContent>
    </Tooltip>
  );
}

export default function ActivityRail(props: ActivityRailProps) {
  const { view, sidebarMode, sidebarOpen, tagCount, onSelectMode, onOpenSettings, collapsed, children } = props;
  const modeActive = (mode: SidebarMode) => view === 'notes' && sidebarOpen && sidebarMode === mode;
  const row = (label: string, text: string, active: boolean | undefined, onClick: () => void, icon: React.ReactNode, badge?: number) => (
    <RailButton label={label} text={text} active={active} collapsed={collapsed} onClick={onClick} badge={badge}>{icon}</RailButton>
  );
  const collapseLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar to icons';
  return (
    <nav aria-label="Activity" className="flex h-full min-h-0 flex-col gap-0.5 p-1">
      <div className={cn('flex min-h-7 items-center gap-1', props.sidebarSide === 'right' && 'flex-row-reverse')}>
        {!collapsed && <>{props.dragHandle}<div className="min-w-0 flex-1">{props.workspaceMenu}</div></>}
        <Tooltip><TooltipTrigger asChild>
          <button type="button" aria-label={collapseLabel} onClick={props.onToggleCollapsed} className="tool-button interactive text-[var(--ink)]">
            {collapsed !== (props.sidebarSide === 'right') ? <ChevronsRight className="h-4 w-4" /> : <ChevronsLeft className="h-4 w-4" />}
          </button>
        </TooltipTrigger><TooltipContent side={props.sidebarSide === 'left' ? 'right' : 'left'}>{collapseLabel}</TooltipContent></Tooltip>
      </div>
      {row('Explorer', 'Files', modeActive('files'), () => onSelectMode('files'), <FileCode2 className="h-4 w-4 shrink-0" />)}
      {row('Tags', 'Tags', modeActive('tags'), () => onSelectMode('tags'), <Tag className="h-4 w-4 shrink-0" />, tagCount)}
      {row('Graph', 'Graph', props.graphOpen, props.onToggleGraph, <Share2 className="h-4 w-4 shrink-0" />)}
      {row('Plugins & integrations', 'Plugins', undefined, () => onOpenSettings('plugins'), <Blocks className="h-4 w-4 shrink-0" />)}
      {!collapsed && <div className="flex min-h-0 flex-1 flex-col pt-3">
        {sidebarMode !== 'files' && <p className="px-2 text-xs text-[var(--ink-muted)]">{sidebarMode === 'search' ? 'Search' : 'Tags'}</p>}
        {children}
      </div>}
      <div className="mt-auto flex shrink-0 flex-col gap-0.5 pt-2">
        {row('Workspaces', 'Workspaces', undefined, () => onOpenSettings('workspaces'), <FolderGit2 className="h-4 w-4 shrink-0" />)}
        {row('Settings', 'Settings', undefined, () => onOpenSettings('appearance'), <Settings className="h-4 w-4 shrink-0" />)}
      </div>
    </nav>
  );
}

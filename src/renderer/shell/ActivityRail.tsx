import * as React from 'react';
import { ChevronsLeft, ChevronsRight } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { cn } from '../lib/utils';

type View = 'notes' | 'gallery';
export type SidebarMode = 'files' | 'search';

interface ActivityRailProps {
  view: View;
  sidebarMode: SidebarMode;
  sidebarOpen: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  children: React.ReactNode;
  sidebarSide: 'left' | 'right';
  dragHandle: React.ReactNode;
  workspaceMenu: React.ReactNode;
  /** Select the content shown below the navigation rows. */
  onSelectMode: (mode: SidebarMode) => void;
}

export default function ActivityRail(props: ActivityRailProps) {
  const { sidebarMode, collapsed, children } = props;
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
      {!collapsed && <div className="flex min-h-0 flex-1 flex-col pt-3">
        {sidebarMode !== 'files' && <p className="px-2 text-xs text-[var(--ink-muted)]">Search</p>}
        {children}
      </div>}
    </nav>
  );
}

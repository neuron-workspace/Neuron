import { useEffect } from 'react';
import { CalloutIcon } from '../features/editor/mdx-components';
import { usePlugins } from '../plugins/host';
import { useTerminalToggle } from '../features/terminal/useTerminalToggle';
import { workspacePanelsPatch, type WorkbenchLayout } from '../lib/layout';
import { parseWorkspacePanels, readableLayout } from './layout';

/** Hands the terminal toggle to the global shortcut handler. Renders nothing. */
export function TerminalShortcut({ toggleRef, showRef, layout, onLayoutChange, onOpenPlugins }: { toggleRef: { current: (() => void) | null }; showRef: { current: (() => boolean) | null }; layout: WorkbenchLayout; onLayoutChange: (patch: Partial<WorkbenchLayout>) => void; onOpenPlugins: () => void }) {
  const { toggle, show } = useTerminalToggle(layout, onLayoutChange, onOpenPlugins);
  toggleRef.current = toggle;
  showRef.current = show;
  return null;
}

/**
 * Applies the sidebar and terminal settings of .neuron/layout.json once the
 * stored layout and the plugin panels are both in, then reports it is done.
 * Renders nothing; it lives inside PluginProvider to see the panel list.
 */
export function WorkspacePanelsApplier({ content, layoutReady, layout, onLayoutChange, onDone }: { content: string | null; layoutReady: boolean; layout: WorkbenchLayout; onLayoutChange: (patch: Partial<WorkbenchLayout>) => void; onDone: () => void }) {
  const { panels, panelsReady } = usePlugins();
  useEffect(() => {
    if (content === null || !layoutReady || !panelsReady) return;
    const patch = workspacePanelsPatch(panels, layout, parseWorkspacePanels(content));
    if (patch) onLayoutChange(patch);
    onDone();
  }, [content, layoutReady, panelsReady, panels, layout, onLayoutChange, onDone]);
  return null;
}

// The app's one notice, over whatever this window shows: notes, the welcome
// page, or Settings.
export function NoticeCallout({ notice, onDismiss }: { notice: string; onDismiss: () => void }) {
  return (
    <div role="alert" data-callout-kind="error" className="callout absolute left-1/2 top-3 z-50 flex max-w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2.5 px-3 py-2 text-xs text-[var(--ink)]">
      <CalloutIcon kind="error" />
      <span>{notice}</span>
      <button className="interactive min-h-[28px] text-[var(--danger)] hover:text-[var(--ink)]" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

/** The info notice and the offers about a changed .neuron/layout.json, under the error notice. */
export function ShellNotices({ info, notice, onDismissInfo, pendingShellConfig, onDismissPending, onUpdateView }: {
  info: string | null; notice: string | null; onDismissInfo: () => void;
  pendingShellConfig: string | null; onDismissPending: () => void; onUpdateView: () => void;
}) {
  return (
    <>
      {info && !notice && (
        <div role="status" data-callout-kind="info" data-link-notice className="callout absolute left-1/2 top-3 z-50 flex max-w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2.5 px-3 py-2 text-xs text-[var(--ink)]">
          <CalloutIcon kind="info" />
          <span>{info}</span>
          <button className="interactive min-h-[28px] rounded px-2 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]" onClick={onDismissInfo}>Dismiss</button>
        </div>
      )}
      {pendingShellConfig && !readableLayout(pendingShellConfig) && (
        // A broken file is never offered: the layout on screen stays.
        <div role="status" data-callout-kind="warning" data-layout-unreadable className="callout absolute left-1/2 top-3 z-50 flex max-w-[min(40rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2.5 px-3 py-2 text-xs text-[var(--ink)]">
          <CalloutIcon kind="warning" />
          <span>Neuron can’t read the workspace layout (.neuron/layout.json): it isn’t a valid layout. The current layout stays until the file is fixed.</span>
          <button className="interactive min-h-[28px] rounded px-2 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]" onClick={onDismissPending}>Dismiss</button>
        </div>
      )}
      {pendingShellConfig && readableLayout(pendingShellConfig) && (
        <div role="status" data-callout-kind="info" className="callout absolute left-1/2 top-3 z-50 flex max-w-[min(40rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2.5 px-3 py-2 text-xs text-[var(--ink)]">
          <CalloutIcon kind="info" />
          <span>The workspace layout (.neuron/layout.json) changed. Update to the latest view?</span>
          <button className="interactive min-h-[28px] rounded px-2 font-medium text-[var(--accent-strong)] hover:bg-[var(--surface-hover)]" onClick={onUpdateView}>Update view</button>
          <button className="interactive min-h-[28px] rounded px-2 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]" onClick={onDismissPending}>Not now</button>
        </div>
      )}
    </>
  );
}

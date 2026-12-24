import { useEffect, useState } from 'react';
import { FolderSync } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { deriveSyncIndicator, type SyncNoticePayload } from '../../../shared/sync-status';

const openSync = () => void window.electronAPI.windowControls.openPage('sync');

/**
 * The status bar's sync state and conflict copy indicator.
 * Shows Synced / Syncing / Not synced since <time> / Paused / Error when sync
 * is active, and always surfaces disk-derived conflict copies in the workspace.
 */
export default function SyncNotice({ onOpenConflicts }: { onOpenConflicts?: () => void }) {
  const [notice, setNotice] = useState<SyncNoticePayload | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const sync = window.electronAPI?.sync;
    if (!sync) return;
    const load = () => { setNow(Date.now()); void sync.status().then(setNotice); };
    load();
    const off = sync.onChanged(load);
    const offNotes = window.electronAPI.onNotesChanged(load);
    const offWatch = window.electronAPI.onWorkspaceChanged?.(load);
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => { off(); offNotes(); offWatch?.(); clearInterval(timer); };
  }, []);
  if (!notice) return null;
  const indicator = deriveSyncIndicator(notice, now);
  const problem = notice.state === 'alarm' || notice.state === 'approval-required' || notice.state === 'paused';
  return (
    <>
      {indicator && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" data-sync-indicator={indicator.kind}
              {...(problem && notice.state ? { 'data-sync-notice': notice.state } : {})}
              onClick={openSync}
              className={`interactive flex items-center gap-1.5 rounded px-1 hover:bg-[var(--surface-hover)] ${
                indicator.kind === 'error' || indicator.kind === 'paused'
                  ? 'text-[var(--danger)]'
                  : indicator.kind === 'not-synced'
                  ? 'text-[var(--warning)]'
                  : 'text-[var(--ink-muted)]'
              }`}>
              <FolderSync size={13} aria-hidden="true" />{indicator.label}
            </button>
          </TooltipTrigger>
          <TooltipContent>{notice.reason ? `${notice.reason} — open Settings → Sync` : 'Open Settings → Sync'}</TooltipContent>
        </Tooltip>
      )}
      {notice.conflicts > 0 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" data-sync-conflicts={notice.conflicts} onClick={() => (onOpenConflicts ? onOpenConflicts() : openSync())}
              className="interactive flex items-center gap-1.5 rounded px-1 text-[var(--warning)] hover:bg-[var(--surface-hover)]">
              Conflicts ({notice.conflicts})
            </button>
          </TooltipTrigger>
          <TooltipContent>Both versions were kept. Compare them, open both, or keep what you want.</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

import { useEffect, useState } from 'react';
import { FolderSync } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';

type Notice = { state: string; reason: string | null; conflicts: number } | null;

const LABEL: Record<string, string> = {
  alarm: 'Sync stopped',
  'approval-required': 'Sync needs your approval',
  paused: 'Sync paused',
};

const openSync = () => void window.electronAPI.windowControls.openPage('sync');

/**
 * The status bar's word on this workspace's sync, only when it needs the user:
 * stopped by a safety check, waiting for approval of a mass change, or paused --
 * and, for as long as any are left in the workspace, how many conflict copies
 * there are (a passing notice is easy to miss for weeks). Settings → Sync
 * explains and acts; this only points there.
 */
export default function SyncNotice() {
  const [notice, setNotice] = useState<Notice>(null);
  useEffect(() => {
    const sync = window.electronAPI?.sync;
    if (!sync) return;
    const load = () => { void sync.status().then(setNotice); };
    load();
    const off = sync.onChanged(load);
    const offNotes = window.electronAPI.onNotesChanged(load);
    return () => { off(); offNotes(); };
  }, []);
  if (!notice) return null;
  const label = LABEL[notice.state];
  return (
    <>
      {label && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" data-sync-notice={notice.state} onClick={openSync}
              className="interactive flex items-center gap-1.5 rounded px-1 text-[var(--danger)] hover:bg-[var(--surface-hover)]">
              <FolderSync size={13} aria-hidden="true" />{label}
            </button>
          </TooltipTrigger>
          <TooltipContent>{notice.reason ? `${notice.reason} — open Settings → Sync` : 'Open Settings → Sync'}</TooltipContent>
        </Tooltip>
      )}
      {notice.conflicts > 0 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" data-sync-conflicts={notice.conflicts} onClick={openSync}
              className="interactive flex items-center gap-1.5 rounded px-1 text-[var(--warning)] hover:bg-[var(--surface-hover)]">
              Conflicts ({notice.conflicts})
            </button>
          </TooltipTrigger>
          <TooltipContent>Both versions were kept. Compare them, keep what you want, delete the copy.</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

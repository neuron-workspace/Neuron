import { useEffect, useState } from 'react';
import { FolderSync } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

type Notice = { state: string; reason: string | null } | null;

const LABEL: Record<string, string> = {
  alarm: 'Sync stopped',
  'approval-required': 'Sync needs your approval',
  paused: 'Sync paused',
};

/**
 * The status bar's word on this workspace's sync, only when it needs the user:
 * stopped by a safety check, waiting for approval of a mass change, or paused.
 * Settings → Sync explains and acts; this only points there.
 */
export default function SyncNotice() {
  const [notice, setNotice] = useState<Notice>(null);
  useEffect(() => {
    const sync = window.electronAPI?.sync;
    if (!sync) return;
    const load = () => { void sync.status().then(setNotice); };
    load();
    return sync.onChanged(load);
  }, []);
  const label = notice && LABEL[notice.state];
  if (!label) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" data-sync-notice={notice.state}
          onClick={() => void window.electronAPI.windowControls.openPage('sync')}
          className="interactive flex items-center gap-1.5 rounded px-1 text-[var(--danger)] hover:bg-[var(--surface-hover)]">
          <FolderSync size={13} aria-hidden="true" />{label}
        </button>
      </TooltipTrigger>
      <TooltipContent>{notice.reason ? `${notice.reason} — open Settings → Sync` : 'Open Settings → Sync'}</TooltipContent>
    </Tooltip>
  );
}

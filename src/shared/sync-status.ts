// What a sync pass reports and what the Settings window shows.
export interface NotSynced { path: string; reason: string }

/** A LAN peer's last replication (peer stores only). Offline is not an error: local sync goes on. */
export interface PeerStatus {
  deviceId: string; state: 'ok' | 'offline' | 'skipped'; reason?: string;
  uploaded: number; downloaded: number; refused: number;
}

export interface SyncReport {
  status: 'synced' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
  reason?: string; uploaded: number; applied: string[]; conflicts: string[];
  notSynced: NotSynced[]; massChange?: { token: string; paths: string[] };
  peers?: PeerStatus[];
}

export type SyncState = 'starting' | 'idle' | 'syncing' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
export interface SyncStatus {
  state: SyncState; reason?: string; report?: SyncReport; lastPass?: number; warning?: string;
  /** Conflict copies still in the workspace (not only this pass's): they stay until the person deals with them. */
  conflictFiles?: string[];
}

/** A conflict copy's name: sync's "(conflict, device, date hash)" or the journal's "(conflict device date)". */
export const isConflictCopy = (path: string): boolean => !/^\.neuron\/activity(?:\.jsonl)?[ .(]/i.test(path.replace(/\\/g, '/')) && /\(conflict[ ,]/.test(path.slice(path.lastIndexOf('/') + 1));

export interface ConflictCopy {
  path: string;
  label: string;
  detail: string;
  size: number;
  mtimeMs: number;
}

export interface ConflictGroup {
  key: string;
  original: string | null;
  originalExists: boolean;
  recovered: boolean;
  copies: ConflictCopy[];
}

export interface ConflictDiffRow {
  kind: 'same' | 'changed' | 'added' | 'removed';
  leftLine: number | null;
  leftText: string;
  rightLine: number | null;
  rightText: string;
}

export interface ConflictComparison {
  original: string | null;
  originalExists: boolean;
  copy: string;
  originalText: string;
  copyText: string;
  rows: ConflictDiffRow[];
}

export interface SyncNoticePayload {
  state: SyncState | null;
  reason: string | null;
  conflicts: number;
  lastSuccessAt: number | null;
  scheduleMs: number;
}

export type SyncIndicatorKind = 'synced' | 'syncing' | 'not-synced' | 'paused' | 'error';

export function deriveSyncIndicator(
  notice: Pick<SyncNoticePayload, 'state' | 'lastSuccessAt' | 'scheduleMs'>,
  now: number,
  formatTime: (ms: number) => string = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
): { kind: SyncIndicatorKind; label: string } | null {
  if (!notice.state) return null;
  if (notice.state === 'alarm' || notice.state === 'approval-required') return { kind: 'error', label: 'Error' };
  if (notice.state === 'paused') return { kind: 'paused', label: 'Paused' };
  if (notice.state === 'syncing' || notice.state === 'starting') return { kind: 'syncing', label: 'Syncing' };
  const stale = notice.lastSuccessAt !== null && notice.scheduleMs > 0 && now - notice.lastSuccessAt > notice.scheduleMs * 3;
  if (stale) return { kind: 'not-synced', label: `Not synced since ${formatTime(notice.lastSuccessAt!)}` };
  if (notice.state === 'waiting') {
    return {
      kind: 'not-synced',
      label: notice.lastSuccessAt !== null ? `Not synced since ${formatTime(notice.lastSuccessAt)}` : 'Not synced',
    };
  }
  return { kind: 'synced', label: 'Synced' };
}

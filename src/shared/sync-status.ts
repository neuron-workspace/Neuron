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

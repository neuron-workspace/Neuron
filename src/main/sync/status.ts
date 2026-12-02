// What a sync pass reports and what the Settings window shows. No imports: the
// renderer type-checks against this file without pulling in the engine.

export interface NotSynced { path: string; reason: string }

export interface SyncReport {
  status: 'synced' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
  reason?: string; uploaded: number; applied: string[]; conflicts: string[];
  notSynced: NotSynced[]; massChange?: { token: string; paths: string[] };
}

export type SyncState = 'starting' | 'idle' | 'syncing' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
export interface SyncStatus {
  state: SyncState; reason?: string; report?: SyncReport; lastPass?: number; warning?: string;
  /** Conflict copies still in the workspace (not only this pass's): they stay until the person deals with them. */
  conflictFiles?: string[];
}

/** A conflict copy's name: sync's "(conflict, device, date hash)" or the journal's "(conflict device date)". */
export const isConflictCopy = (path: string): boolean => /\(conflict[ ,]/.test(path.slice(path.lastIndexOf('/') + 1));

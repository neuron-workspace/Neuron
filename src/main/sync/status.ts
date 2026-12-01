// What a sync pass reports and what the Settings window shows. No imports: the
// renderer type-checks against this file without pulling in the engine.

export interface NotSynced { path: string; reason: string }

export interface SyncReport {
  status: 'synced' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
  reason?: string; uploaded: number; applied: string[]; conflicts: string[];
  notSynced: NotSynced[]; massChange?: { token: string; paths: string[] };
}

export type SyncState = 'starting' | 'idle' | 'syncing' | 'waiting' | 'approval-required' | 'alarm' | 'paused';
export interface SyncStatus { state: SyncState; reason?: string; report?: SyncReport; lastPass?: number; warning?: string }

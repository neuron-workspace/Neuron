export type { NotSynced, SyncReport, SyncState, SyncStatus } from '../../shared/sync-status';

/** A conflict copy's name: sync's "(conflict, device, date hash)" or the journal's "(conflict device date)". */
export const isConflictCopy = (path: string): boolean => !/^\.neuron\/activity(?:\.jsonl)?[ .(]/i.test(path.replace(/\\/g, '/')) && /\(conflict[ ,]/.test(path.slice(path.lastIndexOf('/') + 1));

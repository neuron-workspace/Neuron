import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Columns2, RefreshCw, Trash2 } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import type { ConflictComparison, ConflictGroup } from '../../../shared/sync-status';
import { cn } from '../../lib/utils';

interface ConflictsPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenBoth: (original: string, copy: string) => void;
  onResolved: (original: string | null, copy: string) => void;
}

type PendingConfirm = { copy: string; action: 'keep-copy' | 'keep-original'; original: string | null };

export default function ConflictsPanel({ open, onOpenChange, onOpenBoth, onResolved }: ConflictsPanelProps) {
  const [groups, setGroups] = useState<ConflictGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState<ConflictComparison | null>(null);
  const [confirming, setConfirming] = useState<PendingConfirm | null>(null);

  const load = useCallback(async () => {
    const sync = window.electronAPI?.sync;
    if (!sync?.conflictsList) return;
    setLoading(true);
    setError('');
    try {
      const res = await sync.conflictsList();
      if (res.success) setGroups(res.groups);
      else setError(res.error ?? 'Could not load conflict copies.');
    } catch {
      setError('Could not load conflict copies.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) { setComparison(null); setConfirming(null); setError(''); return; }
    void load();
    const offSync = window.electronAPI?.sync?.onChanged(() => void load());
    const offWatch = window.electronAPI?.onWorkspaceChanged?.(() => void load());
    return () => { offSync?.(); offWatch?.(); };
  }, [open, load]);

  const compare = async (copy: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await window.electronAPI.sync.conflictsCompare(copy);
      if (res.success && res.comparison) setComparison(res.comparison);
      else setError(res.error ?? 'Could not compare conflict copy.');
    } finally {
      setBusy(false);
    }
  };

  const applyConfirm = async () => {
    if (!confirming) return;
    setBusy(true);
    setError('');
    const target = confirming;
    try {
      const res = target.action === 'keep-copy'
        ? await window.electronAPI.sync.conflictsKeepCopy(target.copy)
        : await window.electronAPI.sync.conflictsKeepOriginal(target.copy);
      if (!res.success) {
        setError(res.error ?? 'Could not resolve conflict.');
        return;
      }
      setConfirming(null);
      if (comparison?.copy === target.copy) setComparison(null);
      onResolved(res.original ?? target.original, target.copy);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const total = groups.reduce((sum, g) => sum + g.copies.length, 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-label="Sync conflicts" className="flex max-h-[85vh] max-w-4xl flex-col gap-3">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-8">
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="h-4 w-4 text-[var(--warning)]" aria-hidden="true" />
              Sync conflicts ({total})
            </DialogTitle>
            <Button size="sm" variant="outline" disabled={loading || busy} onClick={() => void load()}>
              <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', loading && 'animate-spin')} />
              Refresh
            </Button>
          </div>
          <DialogDescription className="text-xs text-[var(--ink-secondary)]">
            Both versions were kept. Compare them side-by-side, open both, or keep one version. Replaced conflict copies move to the OS trash.
          </DialogDescription>
        </DialogHeader>

        {error && <p role="alert" className="rounded border border-[var(--danger)] px-3 py-2 text-xs text-[var(--danger)]">{error}</p>}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
          {!loading && groups.length === 0 && (
            <p className="py-8 text-center text-xs text-[var(--ink-muted)]">No conflict copies in this workspace.</p>
          )}

          {groups.map((group) => (
            <section key={group.key} data-conflict-group={group.key} className="rounded-md border border-[var(--divider)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--divider)] pb-2">
                <span className="font-mono text-xs font-medium text-[var(--ink)]">
                  {group.original ?? group.key}
                </span>
                <span className="text-[11px] text-[var(--ink-muted)]">
                  {group.recovered && !group.originalExists
                    ? 'Recovered unsafe path'
                    : group.originalExists
                    ? `${group.copies.length} ${group.copies.length === 1 ? 'copy' : 'copies'}`
                    : 'Original missing'}
                </span>
              </div>

              <ul className="mt-2 space-y-2">
                {group.copies.map((copy) => {
                  const isConfirming = confirming?.copy === copy.path;
                  return (
                    <li key={copy.path} data-conflict-copy={copy.path} className="rounded bg-[var(--surface)] p-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="break-all font-mono text-[var(--ink)]">{copy.path}</div>
                          {(copy.label || copy.detail) && (
                            <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                              {[copy.label, copy.detail].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || !group.original || !group.originalExists}
                            onClick={() => group.original && onOpenBoth(group.original, copy.path)}
                          >
                            <Columns2 className="mr-1 h-3.5 w-3.5" />
                            Open both
                          </Button>
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void compare(copy.path)}>
                            Compare
                          </Button>
                          <Button
                            size="sm"
                            disabled={busy || !group.original}
                            onClick={() => setConfirming({ copy: copy.path, action: 'keep-copy', original: group.original })}
                          >
                            Keep this version
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => setConfirming({ copy: copy.path, action: 'keep-original', original: group.original })}
                          >
                            <Trash2 className="mr-1 h-3.5 w-3.5" />
                            Keep original
                          </Button>
                        </div>
                      </div>

                      {isConfirming && confirming && (
                        <div role="alertdialog" aria-label="Confirm conflict resolution" className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--divider)] pt-2">
                          <span className="text-xs text-[var(--ink-secondary)]">
                            {confirming.action === 'keep-copy'
                              ? `Replace "${confirming.original}" with this copy and move the copy to OS trash?`
                              : `Move conflict copy "${copy.path}" to OS trash?`}
                          </span>
                          <div className="flex gap-1.5">
                            <Button size="sm" disabled={busy} onClick={() => void applyConfirm()}>Confirm</Button>
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}

          {comparison && (
            <section aria-label="Conflict comparison" data-conflict-compare={comparison.copy} className="rounded-md border border-[var(--divider)] p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-[var(--ink)]">Side-by-side comparison (read-only)</h3>
                <Button size="sm" variant="ghost" onClick={() => setComparison(null)}>Close comparison</Button>
              </div>
              <div className="grid grid-cols-2 gap-2 border-b border-[var(--divider)] pb-1 text-[11px] font-medium text-[var(--ink-secondary)]">
                <div className="truncate font-mono">
                  Original: {comparison.original ?? '(none)'}{!comparison.originalExists && comparison.original ? ' (missing)' : ''}
                </div>
                <div className="truncate font-mono">Conflict copy: {comparison.copy}</div>
              </div>
              <div className="mt-1 max-h-64 overflow-auto font-mono text-[11px] leading-5">
                {comparison.rows.length === 0 ? (
                  <div className="py-3 text-center text-[var(--ink-muted)]">Both files are empty.</div>
                ) : (
                  comparison.rows.map((row, idx) => (
                    <div key={idx} className="grid grid-cols-2 gap-2">
                      <div className={cn(
                        'flex gap-2 whitespace-pre-wrap break-words rounded-sm px-1.5',
                        row.kind === 'removed' && 'bg-[var(--danger-surface)]',
                        row.kind === 'changed' && 'bg-[var(--danger-surface)]',
                      )}>
                        <span className="w-7 shrink-0 select-none text-right tabular-nums text-[var(--ink-muted)]">{row.leftLine ?? ''}</span>
                        <span className="min-w-0 flex-1">{row.leftText}</span>
                      </div>
                      <div className={cn(
                        'flex gap-2 whitespace-pre-wrap break-words rounded-sm px-1.5',
                        row.kind === 'added' && 'bg-[var(--positive-surface)]',
                        row.kind === 'changed' && 'bg-[var(--positive-surface)]',
                      )}>
                        <span className="w-7 shrink-0 select-none text-right tabular-nums text-[var(--ink-muted)]">{row.rightLine ?? ''}</span>
                        <span className="min-w-0 flex-1">{row.rightText}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

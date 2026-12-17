import { useEffect, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { usePlugins } from '../../plugins/host';
import { HEADER_BUTTON } from '../database/table-kit';
import { useExplorer } from '../workspace/explorer-state';
import { boardProviders, providerLabel, sendBoardPrompt, setupHint, summaryPrompt, type BoardPrompt } from './board-ai';
import type { BoardDoc } from './model';

type Action = {
  title: string;
  description: string;
  prepare: () => BoardPrompt | null;
  apply: (text: string) => Promise<void>;
};

export function BoardAiAction({ title, description, prepare, apply }: Action) {
  const { connectors, connectorStatus, connectorValues } = usePlugins();
  const [review, setReview] = useState<{ prompt: BoardPrompt | null; provider: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const providers = boardProviders(connectors, connectorStatus);
  const selected = providers.find(c => c.id === review?.provider);
  const close = () => {
    // IPC cannot recall a sent request. Ignore any late reply after dismissal.
    pending.current?.abort();
    setBusy(false);
    setReview(null);
    setError('');
  };
  const confirm = async () => {
    if (busy || !selected || !review?.prompt) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      const result = await sendBoardPrompt(selected.id, review.prompt);
      if (request.signal.aborted) return;
      await apply(result);
      if (!request.signal.aborted) close();
    } catch (err) {
      if (request.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not complete the request.');
      setBusy(false);
    }
  };

  return <>
    <button className={HEADER_BUTTON} onClick={() => setReview({ prompt: prepare(), provider: providers[0]?.id ?? '' })}>{title}</button>
    <Dialog open={!!review} onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto text-sm" onKeyDown={e => e.stopPropagation()}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {!providers.length ? <p>{setupHint}</p> : !review?.prompt ? <p>No visible board text to send.</p> : <>
          <label>Provider
            <select className="field w-full" value={selected?.id ?? ''} disabled={busy}
              onChange={e => setReview({ ...review, provider: e.target.value })}>
              {!selected && <option value="">Choose a provider</option>}
              {providers.map(c => <option key={c.id} value={c.id}>{providerLabel(c, connectorValues(c.id).endpoint)}</option>)}
            </select>
          </label>
          <div className="min-w-0">
            <p>Exact text to send {review.prompt.truncated && <strong>· Truncated to 20,000 characters</strong>}</p>
            <pre className="mt-2 max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--divider)] bg-[var(--canvas)] p-3 text-xs" tabIndex={0}>{review.prompt.text}</pre>
          </div>
        </>}
        {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={close}>{busy ? 'Discard reply' : 'Cancel'}</Button>
          {!providers.length ? <Button onClick={() => { close(); void window.electronAPI.windowControls.openPage('connectors'); }}>Open Connectors</Button>
            : review?.prompt && <Button disabled={busy || !selected} onClick={confirm}>{busy ? 'Sending…' : 'Send'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

export function SummarizeBoard({ visible, path }: { visible: BoardDoc; path: string }) {
  const explorer = useExplorer();
  if (!explorer || explorer.readOnly) return null;
  return <BoardAiAction title="Summarize board" description="Send the visible board text and open the summary in a new Markdown note beside this board."
    prepare={() => summaryPrompt(visible)} apply={async text => {
      // createNote writes the whole file, refreshes the explorer and opens it.
      const base = path.replace(/\.board$/i, '') + ' summary', taken = new Set(explorer.paths.map(p => p.toLowerCase()));
      let name = base + '.md';
      for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} ${i}.md`;
      if (!await explorer.createNote(name, text)) throw new Error('Could not save the summary note.');
    }} />;
}

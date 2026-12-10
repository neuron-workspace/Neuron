import { useEffect, useRef, useState } from 'react';
import type { PublishDeployment, PublishPreview, PublishTarget, RecentWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import PublishPreviewDialog from './PublishPreviewDialog';

type Kind = PublishTarget['kind'];
const inputClass = 'w-full rounded border border-[var(--divider)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--ink)]';
// Read at call time, so no effect depends on the bridge object's identity.
const api = () => window.electronAPI.publish;
type Review = { workspace: string; kind: Kind; preview: PublishPreview };
type Log = { workspace: string; deployments: PublishDeployment[]; damaged: Kind[]; error?: boolean };

/**
 * Publishing a workspace: preview (every note marked `publish: true`), confirm, then the address;
 * and every deployment the publish log holds, each with its own Unpublish.
 */
export default function PublishNotes({ targets, recents, labels }: { targets: PublishTarget[]; recents: RecentWorkspace[]; labels: Record<Kind, string> }) {
  const [chosen, setChosen] = useState('');
  const dir = chosen || recents.find(r => r.isOpener)?.path || recents.find(r => !r.missing)?.path || recents[0]?.path || '';
  const [kind, setKind] = useState<Kind | ''>('');
  const [noindex, setNoindex] = useState(false);
  const [highlighted, setHighlighted] = useState<string[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [published, setPublished] = useState<{ workspace: string; ref: string; url: string } | null>(null);
  const [log, setLog] = useState<Log | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const initialSelection = useRef<ReturnType<ReturnType<typeof api>['takeSelection']> | null>(null);
  const active = kind && targets.some(t => t.kind === kind) ? kind : targets[0]?.kind ?? '';
  const currentLog = log?.workspace === dir ? log : null;
  const deployments = currentLog?.deployments ?? [];
  const damaged = currentLog?.damaged ?? [];
  const missing = recents.find(r => r.path === dir)?.missing;

  useEffect(() => {
    if (!dir) return;
    let current = true;
    void api().deployments(dir).then(result => {
      if (!result.success) throw new Error();
      if (current) setLog({ workspace: dir, deployments: result.deployments ?? [], damaged: result.damaged ?? [] });
    }).catch(() => {
      if (current) setLog({ workspace: dir, deployments: [], damaged: [], error: true });
    });
    return () => { current = false; };
  }, [dir, revision]);

  // "Publish…" in a workspace window hands over the notes it marked, once.
  useEffect(() => {
    let current = true;
    const take = (selection: ReturnType<ReturnType<typeof api>['takeSelection']>) => void selection.then(result => {
      if (!current || !result.success || !result.workspace || !result.paths?.length) return;
      setChosen(result.workspace); setHighlighted(result.paths); setPublished(null); setMessage(''); setReview(null);
    }).catch(() => {});
    // React can set up the initial effect twice. Both runs must read the same one-shot handover.
    initialSelection.current ??= api().takeSelection();
    take(initialSelection.current);
    const unsubscribe = window.electronAPI.windowControls.onShowSection(section => { if (section === 'publish') take(api().takeSelection()); });
    return () => { current = false; unsubscribe(); };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true); setMessage('');
    try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : 'Publish request failed.'); }
    finally { setBusy(false); }
  };
  const showPreview = () => void run(async () => {
    if (!dir || !active) return;
    const result = await api().preview(dir, active, noindex);
    if (!result.success || !result.preview) throw new Error('Could not build the preview. Check the workspace, the target, and the notes marked for publishing.');
    setReview({ workspace: dir, kind: active, preview: result.preview });
  });
  const confirm = () => void run(async () => {
    if (!review || review.workspace !== dir) return;
    const result = await api().publish(review.workspace, review.kind, review.preview.hash);
    setReview(null);
    setRevision(value => value + 1);
    if (!result.success || !result.url || !result.ref) throw new Error('Publishing failed. Build a fresh preview to retry. Check Deployments for any incomplete upload.');
    setPublished({ workspace: review.workspace, ref: result.ref, url: result.url });
  });
  const unpublish = (d: PublishDeployment) => void run(async () => {
    const question = d.removable ? `Unpublish this ${labels[d.kind]} deployment? Its address will stop serving these files.` : 'Clear this incomplete upload from the local log? The provider did not return a deployment ID.';
    if (!window.confirm(question)) return;
    const result = await api().unpublish(dir, d.kind, d.ref);
    setRevision(value => value + 1);
    if (!result.success) throw new Error(`Could not unpublish. Check the deployment and credentials in ${labels[d.kind]}, then try again.`);
    setPublished(previous => previous?.ref === d.ref ? null : previous);
    setMessage(d.removable ? 'Unpublished.' : 'Record cleared.');
  });
  const options = recents.some(r => r.path === dir) || !dir ? recents : [...recents, { path: dir, name: dir, missing: false }];
  const latestUrl = published?.workspace === dir ? published.url : '';
  const activeReview = review?.workspace === dir ? review : null;
  const copy = (url: string) => void navigator.clipboard.writeText(url).then(
    () => setMessage('Address copied.'), () => setMessage('Could not copy the address. Select and copy it manually.'),
  );

  return <section className="space-y-3 border-t border-[var(--divider)] pt-4" aria-labelledby="publish-notes-heading">
    <h3 id="publish-notes-heading" className="font-medium">Publish notes</h3>
    <p className="text-[var(--ink-secondary)]">Every note in the workspace with "publish: true" in its properties is built into a static site. Use Publish… on a note or folder to mark it.</p>
    {message && <p role="status">{message}</p>}
    <label className="block">Workspace<select className={inputClass} value={dir} disabled={busy || !options.length} onChange={event => { setChosen(event.target.value); setHighlighted([]); setPublished(null); setMessage(''); }}>
      {options.map(r => <option key={r.path} value={r.path}>{r.name}{r.missing ? ' (folder unavailable)' : ''}</option>)}
    </select></label>
    {highlighted.length > 0 && <p data-publish-selection className="break-words">Selected from the workspace: {highlighted.slice(0, 5).join(', ')}{highlighted.length > 5 ? ` and ${highlighted.length - 5} more` : ''}</p>}
    {targets.length === 0 ? <p>Add a target above to publish.</p> : <>
      <label className="block">Target<select className={inputClass} value={active} disabled={busy} onChange={event => setKind(event.target.value as Kind)}>
        {targets.map(t => <option key={t.kind} value={t.kind}>{labels[t.kind]}</option>)}
      </select></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={noindex} disabled={busy} onChange={event => setNoindex(event.target.checked)} />Ask search engines not to index it</label>
      <Button type="button" size="sm" disabled={busy || !dir || missing || !active} onClick={showPreview}>Preview…</Button>
    </>}
    {latestUrl && <div role="status" className="space-y-1">
      <p>Published. Share this address.</p>
      <div className="flex items-center gap-2"><code className="select-all break-all rounded bg-[var(--surface-hover)] px-1.5 py-0.5" data-published-url>{latestUrl}</code>
        <Button type="button" size="sm" variant="outline" onClick={() => copy(latestUrl)}>Copy address</Button></div>
    </div>}
    <div>
      <p className="font-medium">Deployments</p>
      {damaged.length > 0 && <p role="alert" className="text-[var(--danger)]">The publish log for {damaged.map(k => labels[k]).join(', ')} cannot be read. Check the provider before publishing again.</p>}
      {currentLog?.error && <p role="alert">Could not read the publish log.</p>}
      {!currentLog && dir && <p role="status">Reading the publish log…</p>}
      {currentLog && !currentLog.error && !damaged.length && !deployments.length && <p className="text-[var(--ink-muted)]">No deployments recorded for this workspace.</p>}
      {deployments.length > 0 && <ul className="mt-1 space-y-2">{deployments.map(d => <li key={d.ref} data-deployment={d.ref} className="rounded border border-[var(--divider)] p-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p>{labels[d.kind]}{d.publishedAt > 0 && ` · ${new Date(d.publishedAt).toLocaleString()}`} · {d.fileCount} file{d.fileCount === 1 ? '' : 's'}{d.status === 'partial' ? ' uploaded · incomplete deployment' : ''}</p>
            <p className="select-all break-all text-[var(--ink-muted)]">{d.url || 'No address available'}</p>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => unpublish(d)}>{d.removable ? 'Unpublish' : 'Clear record'}</Button>
        </div>
      </li>)}</ul>}
    </div>
    <PublishPreviewDialog preview={activeReview?.preview ?? null} target={activeReview ? labels[activeReview.kind] : ''} workspace={options.find(r => r.path === dir)?.name ?? dir} highlighted={highlighted} busy={busy} onPublish={confirm} onCancel={() => setReview(null)} />
  </section>;
}

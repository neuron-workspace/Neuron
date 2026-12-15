import { useEffect, useRef, useState } from 'react';
import type { PublishDeployment, PublishPreview, PublishTarget, RecentWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import PublishPreviewDialog from './PublishPreviewDialog';

type Kind = PublishTarget['kind'];
const inputClass = 'w-full rounded border border-[var(--divider)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--ink)]';
// Read at call time, so no effect depends on the bridge object's identity.
const api = () => window.electronAPI.publish;
type Review = { workspace: string; kind: Kind; preview: PublishPreview };
type Log = { workspace: string; deployments: PublishDeployment[]; damaged: Kind[]; damagedHistory?: boolean; error?: boolean };

function targetLabel(target: PublishTarget) {
  if (target.kind === 's3') return `${target.endpoint} · ${target.bucket}${target.prefix ? ` / ${target.prefix}` : ''}`;
  if (target.kind === 'netlify') return target.site;
  if (target.kind === 'cloudflare') return `${target.account} / ${target.project}`;
  return target.team ? `${target.team} / ${target.project}` : target.project;
}

/**
 * Publishing a workspace: preview (every note marked `publish: true`), confirm, then the address;
 * and every deployment the publish log holds, each with its own Unpublish.
 */
export default function PublishNotes({ targets, recents, labels }: { targets: PublishTarget[]; recents: RecentWorkspace[]; labels: Record<Kind, string> }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const dir = chosen ?? (recents.find(r => r.isOpener)?.path || recents.find(r => !r.missing)?.path || recents[0]?.path || '');
  const [kind, setKind] = useState<Kind | ''>('');
  const [noindex, setNoindex] = useState(false);
  const [highlighted, setHighlighted] = useState<string[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [published, setPublished] = useState<{ workspace: string; ref: string; url: string } | null>(null);
  const [log, setLog] = useState<Log | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [credentialRef, setCredentialRef] = useState('');
  const [credential, setCredential] = useState('');
  const initialSelection = useRef<ReturnType<ReturnType<typeof api>['takeSelection']> | null>(null);
  const active = kind && targets.some(t => t.kind === kind) ? kind : targets[0]?.kind ?? '';
  const currentLog = log?.workspace === dir ? log : null;
  const deployments = currentLog?.deployments ?? [];
  const damaged = currentLog?.damaged ?? [];
  const missing = recents.find(r => r.path === dir)?.missing;

  useEffect(() => {
    let current = true;
    void api().deployments(dir || null).then(result => {
      if (!result.success) throw new Error();
      if (current) setLog({ workspace: dir, deployments: result.deployments ?? [], damaged: result.damaged ?? [], damagedHistory: result.damagedHistory });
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
      setChosen(result.workspace); setHighlighted(result.paths); setPublished(null); setMessage(''); setReview(null); setCredentialRef(''); setCredential('');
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
    if (!result.success || !result.preview) throw new Error(result.error ?? 'Could not build the preview. Check the workspace, the target, and the notes marked for publishing.');
    setReview({ workspace: dir, kind: active, preview: result.preview });
  });
  const confirm = () => void run(async () => {
    if (!review || review.workspace !== dir) return;
    const result = await api().publish(review.workspace, review.kind, review.preview.hash);
    setReview(null);
    setRevision(value => value + 1);
    if (!result.success || !result.url || !result.ref) throw new Error(`${result.error ?? 'Publishing failed.'} Check Deployments for any incomplete upload.`);
    setPublished({ workspace: review.workspace, ref: result.ref, url: result.url });
  });
  const unpublish = (d: PublishDeployment, secret?: string) => void run(async () => {
    const question = d.removable ? `Unpublish the ${labels[d.kind]} deployment for ${targetLabel(d.target)}?` : 'Clear this incomplete upload from the local log?';
    if (secret === undefined) {
      if (!window.confirm(question)) return;
      setCredentialRef('');
      setCredential('');
    }
    const result = secret === undefined ? await api().unpublish(dir || null, d.kind, d.ref)
      : await api().unpublish(dir || null, d.kind, d.ref, secret);
    setRevision(value => value + 1);
    if (result.needsCredentials) setCredentialRef(d.ref);
    if (!result.success) throw new Error(result.error ?? `Could not unpublish. Check the deployment and credentials in ${labels[d.kind]}, then try again.`);
    setCredentialRef('');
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
    <label className="block">Workspace<select className={inputClass} value={dir} disabled={busy} onChange={event => { setChosen(event.target.value); setHighlighted([]); setPublished(null); setMessage(''); setReview(null); setCredentialRef(''); setCredential(''); }}>
      {options.map(r => <option key={r.path} value={r.path}>{r.name}{r.missing ? ' (folder unavailable)' : ''}</option>)}
      <option value="">All deployment records</option>
    </select></label>
    {highlighted.length > 0 && <p data-publish-selection className="break-words">Selected from the workspace: {highlighted.slice(0, 5).join(', ')}{highlighted.length > 5 ? ` and ${highlighted.length - 5} more` : ''}</p>}
    {!dir ? null : targets.length === 0 ? <p>Add a target above to publish.</p> : <>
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
      {(currentLog?.error || currentLog?.damagedHistory) && <p role="alert">Some publish history could not be read. Check the provider for missing deployments.</p>}
      {!currentLog && <p role="status">Reading the publish log…</p>}
      {currentLog && !currentLog.error && !currentLog.damagedHistory && !damaged.length && !deployments.length && <p className="text-[var(--ink-muted)]">{dir ? 'No deployments recorded for this workspace.' : 'No deployments recorded.'}</p>}
      {deployments.length > 0 && <ul className="mt-1 space-y-2">{deployments.map(d => <li key={d.ref} data-deployment={d.ref} className="rounded border border-[var(--divider)] p-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p>{labels[d.kind]}{d.publishedAt > 0 && ` · ${new Date(d.publishedAt).toLocaleString()}`} · {d.fileCount} file{d.fileCount === 1 ? '' : 's'}{d.status === 'partial' ? ' uploaded · incomplete deployment' : ''}</p>
            <p className="break-all text-[var(--ink-muted)]">{targetLabel(d.target)}</p>
            <p className="select-all break-all text-[var(--ink-muted)]">{d.url || 'No address available'}</p>
            {d.unresolved && <p>{d.removable ? 'The provider may have created this deployment. Find and unpublish it before publishing again.' : 'This older attempt has no recovery identifier. Check the provider for the deployment.'}</p>}
          </div>
          {(!d.unresolved || d.removable) && <Button type="button" size="sm" variant="outline" disabled={busy || credentialRef === d.ref} onClick={() => unpublish(d)}>{d.unresolved ? 'Find and unpublish' : d.removable ? 'Unpublish' : 'Clear record'}</Button>}
        </div>
        {credentialRef === d.ref && <form className="mt-2 space-y-2" onSubmit={event => { event.preventDefault(); const secret = credential; setCredential(''); unpublish(d, secret); }}>
          <label className="block">Credentials JSON for {targetLabel(d.target)}<input className={inputClass} type="password" required autoComplete="off" value={credential} onChange={event => setCredential(event.target.value)} /></label>
          <Button type="submit" size="sm" disabled={busy || !credential}>Save credentials and unpublish</Button>{' '}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setCredentialRef(''); setCredential(''); }}>Cancel</Button>
        </form>}
      </li>)}</ul>}
    </div>
    <PublishPreviewDialog preview={activeReview?.preview ?? null} target={activeReview ? labels[activeReview.kind] : ''} workspace={options.find(r => r.path === dir)?.name ?? dir} highlighted={highlighted} busy={busy} onPublish={confirm} onCancel={() => setReview(null)} />
  </section>;
}

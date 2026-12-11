import { useEffect, useState } from 'react';
import type { PublishTarget, RecentWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import PublishNotes from './PublishNotes';

type Kind = PublishTarget['kind'];
const labels: Record<Kind, string> = { cloudflare: 'Cloudflare Pages', netlify: 'Netlify', vercel: 'Vercel', s3: 'S3 / R2 public bucket' };
const fields: Record<Kind, { key: string; label: string; optional?: boolean }[]> = {
  cloudflare: [{ key: 'account', label: 'Account ID' }, { key: 'project', label: 'Project name' }],
  netlify: [{ key: 'site', label: 'Site ID' }],
  vercel: [{ key: 'project', label: 'Project name' }, { key: 'team', label: 'Team ID', optional: true }],
  s3: [{ key: 'endpoint', label: 'S3 API endpoint' }, { key: 'region', label: 'Region' }, { key: 'bucket', label: 'Bucket' }, { key: 'prefix', label: 'Prefix (ending in /)', optional: true }, { key: 'publicBase', label: 'Public bucket URL', optional: true }],
};
const inputClass = 'w-full rounded border border-[var(--divider)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--ink)]';

export default function PublishPage({ recents = [] }: { recents?: RecentWorkspace[] }) {
  const [targets, setTargets] = useState<PublishTarget[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [kind, setKind] = useState<Kind>('cloudflare');
  const [values, setValues] = useState<Record<string, string>>({});
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [adding, setAdding] = useState(false);
  const [s3Replacement, setS3Replacement] = useState<string | null>(null);
  const refresh = async () => {
    const result = await window.electronAPI.publish.targets();
    if (!result.success || !result.targets) throw new Error('Could not load publishing targets.');
    setTargets(result.targets); setLoaded(true);
  };
  useEffect(() => { void refresh().catch(() => setMessage('Could not load publishing targets.')); }, []);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setMessage('');
    try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : 'Publish request failed.'); }
    finally { setBusy(false); }
  };
  const add = () => void run(async () => {
    const target = { kind, ...Object.fromEntries(fields[kind].filter(f => values[f.key]?.trim()).map(f => [f.key, values[f.key].trim()])) } as PublishTarget;
    const saved = await window.electronAPI.publish.saveTarget(target);
    if (!saved.success) throw new Error('Could not save target. Check its fields.');
    const secret = token; setToken('');
    const stored = await window.electronAPI.publish.saveToken(kind, secret, target.kind === 's3' ? target : undefined);
    if (!stored.success && target.kind === 's3') {
      setAdding(false); setValues({}); await refresh();
      throw new Error('Could not store S3 credentials. Check the target and use Update credentials.');
    }
    if (!stored.success) { const rollback = await window.electronAPI.publish.deleteTarget(kind); await refresh(); throw new Error(rollback.success ? 'Could not store credentials. The target was not added.' : 'Could not store credentials or remove the incomplete target. Remove it and try again.'); }
    setValues({}); setAdding(false); await refresh(); setMessage('Target added.');
  });
  return <section className="space-y-4 text-sm">
    <p className="text-[var(--ink-secondary)]">Publishing makes selected notes public. Targets and credentials are separate from sync. htmx views cannot be published.</p>
    {message && <p role="status">{message}</p>}
    {loaded && targets.length === 0 && <p>No publishing targets configured.</p>}
    <ul className="space-y-2">{targets.map(target => <li key={target.kind} className="rounded border border-[var(--divider)] p-3">
      <div className="font-medium">{labels[target.kind]}</div>
      <p className="text-[var(--ink-muted)]">{fields[target.kind].filter(field => field.key in target && target[field.key as keyof typeof target]).map(field => `${field.label}: ${(target as unknown as Record<string, string>)[field.key]}`).join(' · ')}</p>
      <div className="mt-2 flex gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
          const result = await window.electronAPI.publish.test(target.kind);
          if (!result.success) throw new Error(result.error ?? 'Connection failed. Check the target and credentials.');
          setMessage(`${labels[target.kind]} connection succeeded.`);
        })}>Test connection</Button>
        {target.kind === 's3' && <Button type="button" size="sm" variant="outline" disabled={busy || s3Replacement !== null} onClick={() => setS3Replacement('')}>Update credentials</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
          if (!window.confirm('Remove this target and its credentials? Unpublish existing deployments first.')) return;
          if (target.kind === 's3') {
            const cleared = await window.electronAPI.publish.clearToken(target.kind);
            if (!cleared.success) throw new Error('Could not clear credentials.');
            setS3Replacement(null);
          }
          const result = await window.electronAPI.publish.deleteTarget(target.kind);
          if (!result.success) throw new Error('Could not remove target.');
          await refresh();
          if (target.kind !== 's3' && !(await window.electronAPI.publish.clearToken(target.kind)).success) throw new Error('Target removed, but credentials could not be cleared.');
          setMessage('Target removed.');
        })}>Remove</Button>
      </div>
      {target.kind === 's3' && s3Replacement !== null && <form className="mt-2 space-y-2" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          setS3Replacement('');
          const result = await window.electronAPI.publish.saveToken('s3', s3Replacement, target);
          if (!result.success) throw new Error('Could not store credentials.');
          setS3Replacement(null);
          setMessage('Credentials saved.');
        });
      }}>
        <label className="block">Credentials JSON for {target.bucket}<input className={inputClass} type="password" required autoComplete="off" value={s3Replacement} onChange={event => setS3Replacement(event.target.value)} /></label>
        <Button type="submit" size="sm" disabled={busy || !s3Replacement}>Save credentials</Button>{' '}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setS3Replacement(null)}>Cancel</Button>
      </form>}
    </li>)}</ul>
    {!adding ? <Button type="button" size="sm" disabled={!loaded || targets.length === Object.keys(labels).length} onClick={() => {
      const available = (Object.keys(labels) as Kind[]).find(key => !targets.some(target => target.kind === key));
      if (available) { setKind(available); setAdding(true); }
    }}>Add target</Button> : <form className="space-y-3" onSubmit={event => { event.preventDefault(); add(); }}>
      <label className="block">Provider<select className={inputClass} value={kind} onChange={event => { setKind(event.target.value as Kind); setValues({}); setToken(''); }}>
        {(Object.keys(labels) as Kind[]).map(k => <option key={k} value={k} disabled={targets.some(t => t.kind === k)}>{labels[k]}</option>)}
      </select></label>
      {targets.some(t => t.kind === kind) ? <p>Remove the existing target before adding another for this provider.</p> : <>
        {fields[kind].map(field => <label className="block" key={field.key}>{field.label}{field.optional && ' (optional)'}<input className={inputClass} required={!field.optional} value={values[field.key] ?? ''} onChange={event => setValues({ ...values, [field.key]: event.target.value })} /></label>)}
        {kind === 's3' && <p className="text-[var(--ink-secondary)]">For R2, enter the public bucket URL from the R2 dashboard. Include a path if the URL serves the bucket under a path.</p>}
        {kind === 'vercel' && <p>Vercel Hobby is for non-commercial use.</p>}
        <label className="block">{kind === 's3' ? 'Credentials JSON (accessKeyId and secretAccessKey)' : 'API token'}<input className={inputClass} type="password" autoComplete="off" required value={token} onChange={event => setToken(event.target.value)} /></label>
        <p>Credentials are stored securely and cannot be viewed again.</p>
        <Button type="submit" size="sm" disabled={busy || !token}>Save target</Button>{' '}
      </>}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setAdding(false); setToken(''); setValues({}); }}>Cancel</Button>
    </form>}
    {loaded && <PublishNotes targets={targets} recents={recents} labels={labels} />}
  </section>;
}

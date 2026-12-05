import { useState } from 'react';
import type { S3Target, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';

// An S3-compatible store in the Settings window's Sync section. Nothing is filled
// in for the person: no endpoint, region or bucket. The access key goes one way,
// to main; this page only learns whether one is saved, and forgets what was typed.

export interface S3Fields { endpoint: string; region: string; bucket: string; prefix: string; spkiPin: string }
export const EMPTY_S3: S3Fields = { endpoint: '', region: '', bucket: '', prefix: '', spkiPin: '' };
export const s3Target = (f: S3Fields): S3Target => ({ kind: 's3', endpoint: f.endpoint, region: f.region, bucket: f.bucket, prefix: f.prefix, spkiPin: f.spkiPin });

const api = () => window.electronAPI.sync;
const inputClass = 'mt-1 block w-full rounded-md border border-[var(--divider)] bg-transparent px-2 py-1 font-mono text-[13px]';

export function Field({ label, value, onChange, placeholder, type = 'text' }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; type?: string }) {
  return (
    <label className="block text-xs text-[var(--ink-secondary)]">
      {label}
      <input aria-label={label} type={type} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)}
        spellCheck={false} autoComplete="off" className={inputClass} />
    </label>
  );
}

/** Where the store is, the write-only access key, and "Test connection". `fields` is absent once the workspace syncs. */
export function S3Setup({ row, fields, onFields }: { row: SyncWorkspace; fields?: S3Fields; onFields?: (f: S3Fields) => void }) {
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secret, setSecret] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof S3Fields) => (v: string) => fields && onFields?.({ ...fields, [key]: v });
  const act = (task: () => Promise<{ success: boolean; error?: string }>, ok: string, after?: () => void) => {
    setBusy(true); setNote(null);
    void task().then((r) => { setBusy(false); setNote(r.success ? { ok: true, text: ok } : { ok: false, text: r.error ?? 'That did not work.' }); after?.(); });
  };
  const save = () => act(() => api().s3SaveKey(row.path, { accessKeyId: accessKeyId.trim(), secretAccessKey: secret.trim() }), 'Access key saved.', () => {
    // Write-only: what was typed is gone from this page either way.
    setSecret(''); setAccessKeyId('');
  });
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3" data-sync-s3>
      {fields && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Endpoint" value={fields.endpoint} onChange={set('endpoint')} placeholder="Blank for AWS S3" />
          <Field label="Region" value={fields.region} onChange={set('region')} />
          <Field label="Bucket" value={fields.bucket} onChange={set('bucket')} />
          <Field label="Key prefix (optional)" value={fields.prefix} onChange={set('prefix')} />
          <div className="col-span-2"><Field label="Certificate pin (optional)" value={fields.spkiPin} onChange={set('spkiPin')} placeholder="base64 SHA-256 of the server key, for a self-hosted store" /></div>
        </div>
      )}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Field label="Access key ID" value={accessKeyId} onChange={setAccessKeyId} />
        <Field label="Secret access key" type="password" value={secret} onChange={setSecret} />
      </div>
      <p className="mt-2 text-xs text-[var(--ink-muted)]" data-sync-s3-key={row.s3Key ? 'saved' : 'none'}>
        {row.s3Key ? 'An access key is saved for this workspace (kept in this computer\'s keychain).' : 'No access key saved.'}
      </p>
      <p className="mt-1 text-xs leading-5 text-[var(--ink-secondary)]">
        Use a key that can reach this bucket only. A key without delete permission makes the store append-only;
        pairing messages then stay behind in the bucket, which is harmless.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || !accessKeyId.trim() || !secret.trim()} onClick={save}>Save key</Button>
        {row.s3Key && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => api().s3ClearKey(row.path), 'Access key removed.')}>Remove key</Button>}
        {fields && <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api().s3Test(row.path, s3Target(fields)), 'Connection works: the store keeps each object write-once.')}>Test connection</Button>}
      </div>
      {note && <p role={note.ok ? 'status' : 'alert'} className={cn('mt-2 text-xs', note.ok ? 'text-[var(--ink-secondary)]' : 'text-[var(--danger)]')}>{note.text}</p>}
    </div>
  );
}

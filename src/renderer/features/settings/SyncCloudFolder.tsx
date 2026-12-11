import { useState } from 'react';
import { DROPBOX_CALLBACK, ONEDRIVE_CALLBACK, type PlainCloudForm, type PlainCloudKind } from '../../../shared/plain-cloud';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import type { SyncResult, SyncWorkspace } from '../../electron.d';

const providerFields = {
  graph: { name: 'OneDrive', id: 'OneDrive client ID', folder: 'OneDrive folder path', placeholder: 'Projects/Notes' },
  dropbox: { name: 'Dropbox', id: 'Dropbox app key', folder: 'Dropbox folder path', placeholder: 'Shared/Notes' },
  drive: { name: 'Google Drive', id: 'Google Drive client ID', folder: 'Google Drive folder link or ID', placeholder: 'https://drive.google.com/drive/folders/…' },
};

export default function SyncCloudFolder({ row, kind, connect, onChange }: {
  row: SyncWorkspace;
  kind: PlainCloudKind;
  connect: (dir: string, target: PlainCloudForm) => Promise<SyncResult>;
  onChange: () => void;
}) {
  const { name, id, folder: folderLabel, placeholder } = providerFields[kind];
  const [clientId, setClientId] = useState('');
  const [driveClientSecret, setDriveClientSecret] = useState('');
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const result = await connect(row.path, { provider: { kind, clientId }, folder,
        ...(kind === 'drive' && driveClientSecret.trim() ? { driveClientSecret: driveClientSecret.trim() } : {}),
      });
      if (result.success) onChange();
      else setError(result.error ?? `Could not connect ${name}.`);
    } catch {
      setError(`Could not connect ${name}. Try again.`);
    } finally { setBusy(false); }
  }

  return (
    <form className="mt-3 grid gap-2 text-xs text-[var(--ink-secondary)]" onSubmit={(event) => void submit(event)}>
      <p>{kind === 'drive'
        ? 'Sync readable files both ways. Google requests full Drive access. Neuron syncs the folder you choose and keeps concurrent edits as conflict copies.'
        : `${name} and anyone with folder access can read the synced filenames and contents.`}</p>
      <label className="grid gap-1">{id}
        <Input autoComplete="off" spellCheck={false} required disabled={busy} value={clientId} onChange={(event) => setClientId(event.target.value)} />
      </label>
      {kind === 'drive' && <label className="grid gap-1">Google Drive Desktop app client secret (if required)
        <Input type="password" autoComplete="off" spellCheck={false} disabled={busy} value={driveClientSecret} onChange={(event) => setDriveClientSecret(event.target.value)} />
      </label>}
      <label className="grid gap-1">{folderLabel}
        <Input autoComplete="off" spellCheck={false} required disabled={busy} placeholder={placeholder} value={folder} onChange={(event) => setFolder(event.target.value)} />
      </label>
      {kind === 'dropbox' && <p>In a Full Dropbox app registration, add <code className="break-all">{DROPBOX_CALLBACK}</code> as a redirect URI.</p>}
      {kind === 'graph' && <p>Register <code className="break-all">{ONEDRIVE_CALLBACK}</code> as a native redirect URI in the app manifest.</p>}
      <div className="flex items-center gap-2">
        <Button size="sm" type="submit" disabled={busy || !clientId.trim() || !folder.trim()}>{busy ? 'Waiting for sign-in…' : `Connect ${name}`}</Button>
      </div>
      {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
    </form>
  );
}

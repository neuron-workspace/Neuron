import { useState } from 'react';
import type { SyncResult, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';

export function WebDavSetup({ row, run }: { row: SyncWorkspace; run: (task: () => Promise<SyncResult>) => void }) {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [fingerprint, setFingerprint] = useState<string | null | undefined>();
  const [busy, setBusy] = useState(false);
  return <div className="mt-2 space-y-2 text-xs">
    <p>WebDAV stores readable file names and contents on the server.</p>
    <label>WebDAV URL <input aria-label="WebDAV URL" value={url} disabled={busy} onChange={e => { setUrl(e.target.value); setFingerprint(undefined); }} /></label>{' '}
    <label>Username <input aria-label="WebDAV username" value={username} onChange={e => setUsername(e.target.value)} /></label>{' '}
    <label>App password <input aria-label="WebDAV app password" type="password" value={password} onChange={e => setPassword(e.target.value)} /></label>{' '}
    {fingerprint && <p>Verify this SPKI-SHA256 fingerprint with your server administrator before confirming: <strong className="break-all font-mono">{fingerprint}</strong></p>}
    <Button size="sm" disabled={busy} onClick={() => run(async () => {
      setBusy(true);
      try {
        if (fingerprint === undefined) {
          const result = await window.electronAPI.sync.webDavFingerprint(row.path, { url });
          if (!result.success) return result;
          if (result.fingerprint) { setFingerprint(result.fingerprint); return result; }
        }
        const result = await window.electronAPI.sync.webDavSetup(row.path, { url, ...(fingerprint ? { spkiPin: fingerprint } : {}) }, { username, password });
        if (result.success) setPassword('');
        return result;
      } finally { setBusy(false); }
    })}>{fingerprint ? 'Confirm fingerprint and connect' : 'Connect WebDAV'}</Button>
  </div>;
}

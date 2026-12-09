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
    {fingerprint && <div data-webdav-fingerprint>
      <p>This server&rsquo;s certificate is not publicly trusted (for example, it is self-signed). Check that this key fingerprint (SPKI-SHA256) matches the one your server or its administrator shows. Neuron will then trust only this key for this server, and stop if it ever changes.</p>
      <p><strong className="break-all font-mono">{fingerprint}</strong></p>
    </div>}
    <Button size="sm" disabled={busy} onClick={() => run(async () => {
      setBusy(true);
      try {
        // Ask first: a publicly trusted (or loopback http) server needs no pin and connects in this click.
        if (fingerprint === undefined) {
          const result = await window.electronAPI.sync.webDavFingerprint(row.path, { url });
          if (!result.success) return result;
          if (result.fingerprint) { setFingerprint(result.fingerprint); return { success: true }; }
        }
        const result = await window.electronAPI.sync.webDavSetup(row.path, { url, ...(fingerprint ? { spkiPin: fingerprint } : {}) }, { username, password });
        // On failure, check the server again next time rather than reuse a key it may no longer present.
        if (result.success) setPassword(''); else setFingerprint(undefined);
        return result;
      } finally { setBusy(false); }
    })}>{fingerprint ? 'Confirm fingerprint and connect' : 'Connect WebDAV'}</Button>
    {fingerprint && <>{' '}<Button size="sm" variant="outline" disabled={busy} onClick={() => setFingerprint(undefined)}>Cancel</Button></>}
  </div>;
}

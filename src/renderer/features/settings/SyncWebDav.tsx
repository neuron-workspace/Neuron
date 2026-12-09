import { useState } from 'react';
import type { SyncResult, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';

export function WebDavSetup({ row, run }: { row: SyncWorkspace; run: (task: () => Promise<SyncResult>) => void }) {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  return <div className="mt-2 space-y-2 text-xs">
    <p>WebDAV stores readable file names and contents on the server.</p>
    <label>WebDAV URL <input aria-label="WebDAV URL" value={url} onChange={e => setUrl(e.target.value)} /></label>{' '}
    <label>Username <input aria-label="WebDAV username" value={username} onChange={e => setUsername(e.target.value)} /></label>{' '}
    <label>App password <input aria-label="WebDAV app password" type="password" value={password} onChange={e => setPassword(e.target.value)} /></label>{' '}
    <Button size="sm" onClick={() => run(async () => { const result = await window.electronAPI.sync.webDavSetup(row.path, { url }, { username, password }); if (result.success) setPassword(''); return result; })}>Connect WebDAV</Button>
  </div>;
}

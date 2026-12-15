import { useState } from 'react';
import type { RepositoryInfo } from '../../electron.d';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';

const providers = [
  { name: 'Google Drive', hint: /google drive|my drive/i, steps: 'Open the workspace folder in Drive, choose Share, and invite people as Editors or Viewers.' },
  { name: 'OneDrive', hint: /onedrive/i, steps: 'Open the workspace folder in OneDrive, choose Share, and set Can edit or Can view in the link settings.' },
  { name: 'Dropbox', hint: /dropbox/i, steps: 'Open the workspace folder in Dropbox, choose Share, and invite people with Can edit or Can view access.' },
  { name: 'iCloud Drive', hint: /icloud|mobile documents/i, steps: 'Open the workspace folder in iCloud Drive, choose Share or Collaborate, and choose Can make changes or View only.' },
  { name: 'Nextcloud', hint: /nextcloud/i, steps: 'Open the workspace folder in Nextcloud Files, choose Sharing, and invite people. Use the share’s editing permissions to give them view-only access if needed.' },
  { name: 'Another provider', hint: /./, steps: 'Share the workspace folder using your provider’s folder sharing controls. Set each person’s edit or view access there.' },
];

export default function ShareWorkspaceDialog({ repository, onClose }: { repository: RepositoryInfo; onClose: () => void }) {
  const [choice, setChoice] = useState(() => Math.max(0, providers.findIndex(({ hint }) => hint.test(repository.path))));
  const [error, setError] = useState('');
  async function reveal() {
    setError('');
    try { if ((await window.electronAPI.repository.reveal(repository.path)).success) return; } catch { /* show the same recovery below */ }
    setError('Could not find this workspace folder.');
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-md">
        <DialogHeader>
          <DialogTitle>Share {repository.name}</DialogTitle>
          <DialogDescription>People with folder access can read the files. They can open the shared folder in Neuron after accepting the invitation.</DialogDescription>
        </DialogHeader>
        <label className="grid gap-1 text-sm font-medium">
          Folder provider
          <select className="rounded-md border border-[var(--divider)] bg-[var(--nav)] px-2 py-1.5" value={choice} onChange={(event) => setChoice(Number(event.target.value))}>
            {providers.map(({ name }, index) => <option key={name} value={index}>{name}</option>)}
          </select>
        </label>
        <p className="text-sm leading-6 text-[var(--ink-secondary)]">{providers[choice].steps}</p>
        {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
        <DialogFooter><Button variant="outline" size="sm" onClick={() => void reveal()}>Show local folder</Button><Button size="sm" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

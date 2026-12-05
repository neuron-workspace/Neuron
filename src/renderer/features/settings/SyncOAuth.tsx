import { useState } from 'react';
import type { OAuthTarget, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { Field } from './SyncS3';

// OneDrive, Dropbox or Google Drive in the Settings window's Sync section. The
// person enters their own app's public client id: nothing is filled in. Signing in
// happens in the system browser and the tokens stay in main; this page only learns
// which app is signed in.

export type OAuthKind = OAuthTarget['kind'];
export const OAUTH_NAMES: Record<OAuthKind, string> = { graph: 'OneDrive', dropbox: 'Dropbox', drive: 'Google Drive' };
const PLACEHOLDERS: Record<OAuthKind, string> = {
  graph: 'Application (client) ID of your Azure app registration', dropbox: 'App key from the Dropbox App Console', drive: 'OAuth client ID from the Google Cloud console',
};
const WHERE: Record<OAuthKind, string> = { graph: 'its own app folder in your OneDrive', dropbox: 'its own app folder in your Dropbox', drive: 'a "Neuron Sync" folder in your Google Drive' };
export const oauthTarget = (kind: OAuthKind, clientId: string): OAuthTarget => ({ kind, clientId: clientId.trim() });

const api = () => window.electronAPI.sync;

/** Client id, Sign in / Sign out and "Test connection". Without `onClientId` (a workspace that syncs) the id is typed here only to sign in again. */
export function OAuthSetup({ row, kind, clientId: given, onClientId }: { row: SyncWorkspace; kind: OAuthKind; clientId?: string; onClientId?: (v: string) => void }) {
  const [own, setOwn] = useState('');
  const clientId = given ?? own;
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const name = OAUTH_NAMES[kind];
  const signedIn = row.oauth?.kind === kind && (!onClientId || row.oauth.clientId === clientId.trim());
  const act = (task: () => Promise<{ success: boolean; error?: string }>, ok: string) => {
    setBusy(true); setNote(null);
    void task().then((r) => { setBusy(false); setNote(r.success ? { ok: true, text: r.error ?? ok } : { ok: false, text: r.error ?? 'That did not work.' }); });
  };
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3" data-sync-oauth={kind}>
      {!signedIn && (
        <Field label={`${name} client ID`} value={clientId} onChange={onClientId ?? setOwn}
          placeholder={PLACEHOLDERS[kind]} />
      )}
      <p className="mt-2 text-xs text-[var(--ink-muted)]" data-sync-oauth-state={signedIn ? 'signed-in' : 'none'}>
        {signedIn ? `Signed in to ${name} (kept in this computer's keychain).` : `Not signed in to ${name}.`}
      </p>
      <p className="mt-1 text-xs leading-5 text-[var(--ink-secondary)]">
        Neuron syncs into {WHERE[kind]}, encrypted. Sign in opens your browser; Neuron never sees your password.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {!signedIn && (
          <Button size="sm" variant="outline" disabled={busy || !clientId.trim()} onClick={() => act(() => api().oauthSignIn(row.path, oauthTarget(kind, clientId)), `Signed in to ${name}.`)}>
            {busy ? 'Waiting for the browser…' : 'Sign in'}
          </Button>
        )}
        {row.oauth && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => api().oauthSignOut(row.path), 'Signed out.')}>Sign out</Button>}
        {signedIn && onClientId && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api().storeTest(row.path, oauthTarget(kind, clientId)), `Connection works: Neuron can reach ${WHERE[kind]}.`)}>Test connection</Button>
        )}
      </div>
      {note && <p role={note.ok ? 'status' : 'alert'} className={cn('mt-2 text-xs', note.ok ? 'text-[var(--ink-secondary)]' : 'text-[var(--danger)]')}>{note.text}</p>}
    </div>
  );
}

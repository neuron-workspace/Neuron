import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, FolderSync, KeyRound } from 'lucide-react';
import type { StoreTarget, SyncResult, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { EMPTY_S3, S3Setup, s3Target, type S3Fields } from './SyncS3';
import { OAuthSetup, oauthTarget, type OAuthKind } from './SyncOAuth';
import { WebDavSetup } from './SyncWebDav';
import SyncCloudFolder from './SyncCloudFolder';
import type { PlainCloudKind } from '../../../shared/plain-cloud';
import { EMPTY_NEURON, NeuronSetup, neuronTarget, type NeuronFields } from './SyncNeuron';

type StoreKind = Exclude<SyncWorkspace['storeKind'], 'peer' | null>;
type FolderKind = 'webdav' | `plain-${PlainCloudKind}`;
/** What the person chose and typed so far, per workspace. Never prefilled. */
interface StorePick { kind: StoreKind; s3: S3Fields; clientId: string; neuron: NeuronFields }
const FRESH: StorePick = { kind: 'folder', s3: EMPTY_S3, clientId: '', neuron: EMPTY_NEURON };
const PRIVATE_KINDS: Array<[StoreKind, string]> = [['folder', 'Folder'], ['s3', 'S3-compatible'], ['graph', 'OneDrive'], ['dropbox', 'Dropbox'], ['drive', 'Google Drive'], ['neuron', 'Neuron Server']];
const FOLDER_KINDS: Array<[StoreKind, string]> = [['webdav', 'WebDAV'], ['plain-graph', 'OneDrive folder'], ['plain-dropbox', 'Dropbox folder'], ['plain-drive', 'Google Drive folder']];
const STORE_GROUPS = [{ label: 'Plain folders', kinds: FOLDER_KINDS }, { label: 'Private sync', kinds: PRIVATE_KINDS }];
const isFolderKind = (kind: SyncWorkspace['storeKind']): kind is FolderKind => kind === 'webdav' || !!kind?.startsWith('plain-');
const cloudKind = (kind: StoreKind): PlainCloudKind | null => kind === 'plain-graph' ? 'graph' : kind === 'plain-dropbox' ? 'dropbox' : kind === 'plain-drive' ? 'drive' : null;
const isOAuth = (kind: StoreKind | 'peer' | null): kind is OAuthKind => kind === 'graph' || kind === 'dropbox' || kind === 'drive';
const targetOf = (p: StorePick | undefined): StoreTarget | undefined =>
  !p || p.kind === 'folder' || isFolderKind(p.kind) ? undefined : p.kind === 's3' ? s3Target(p.s3) : p.kind === 'neuron' ? neuronTarget(p.neuron) : oauthTarget(p.kind, p.clientId);

// The Sync section of the Settings window. Only this window may set sync up:
// it loads no plugins, so the recovery key it shows once is never visible to
// plugin code. Main checks the typed-back part of the key, not this page.

const api = () => window.electronAPI.sync;

function statusLine(row: SyncWorkspace): { text: string; tone: 'ok' | 'muted' | 'warn' } {
  if (!row.open) return { text: 'Open this workspace to sync it.', tone: 'muted' };
  const s = row.status;
  if (!s || s.state === 'starting') return { text: 'Starting…', tone: 'muted' };
  const when = s.lastPass ? ` · ${new Date(s.lastPass).toLocaleTimeString()}` : '';
  switch (s.state) {
    case 'idle': return { text: `Up to date${when}`, tone: 'ok' };
    case 'syncing': return { text: 'Syncing…', tone: 'muted' };
    case 'waiting': return { text: `Waiting: ${s.reason ?? 'the sync folder is not complete yet'}${when}`, tone: 'muted' };
    case 'approval-required': return { text: 'Needs your approval before it changes many files', tone: 'warn' };
    case 'alarm': return { text: `Stopped: ${s.reason ?? 'the sync folder failed a safety check'}`, tone: 'warn' };
    case 'paused': return { text: `Sync paused: ${s.reason ?? 'unknown reason'}${when}`, tone: 'warn' };
  }
}

function RecoveryKey({ row, run }: { row: SyncWorkspace; run: (task: () => Promise<SyncResult>) => void }) {
  const [typed, setTyped] = useState('');
  const groups = row.pending!.split('-');
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3" data-sync-recovery>
      <div className="flex items-center gap-2 text-[13px] font-medium"><KeyRound className="h-4 w-4" />Your recovery key</div>
      <p className="mt-1 text-xs leading-5 text-[var(--ink-secondary)]">
        Write it down or save it in a password manager. If you lose every device and this key, the synced notes cannot be recovered — not by anyone.
        Neuron keeps it nowhere.
      </p>
      <code aria-label="Recovery key" className="mt-2 block select-all break-words rounded bg-[var(--surface-hover)] px-2 py-1.5 font-mono text-[13px] tracking-wide">{row.pending}</code>
      <label className="mt-3 block text-xs text-[var(--ink-secondary)]">
        To confirm you saved it, type its last three groups ({groups.length - 2}–{groups.length})
        <input aria-label="Last three groups of the recovery key" value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} autoComplete="off"
          className="mt-1 block w-full rounded-md border border-[var(--divider)] bg-transparent px-2 py-1 font-mono text-[13px]" />
      </label>
      <div className="mt-2 flex gap-2">
        <Button size="sm" onClick={() => run(() => api().confirm(row.path, typed))}>Confirm and start syncing</Button>
        <Button size="sm" variant="outline" onClick={() => run(() => api().cancel(row.path))}>Cancel</Button>
      </div>
    </div>
  );
}

/** Ask `poll` every 1.5 s while mounted and `active`; the answer goes to `onResult`. */
function usePoll<T>(active: boolean, poll: () => Promise<T>, onResult: (value: T) => void) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const tick = () => { void poll().then((value) => { if (!stopped) onResult(value); }); };
    tick();
    const timer = setInterval(tick, 1500);
    return () => { stopped = true; clearInterval(timer); };
  }, [active]); // ponytail: poll/onResult are fresh closures each render; only the active flag restarts the timer

}

const Code = ({ code }: { code: string }) => (
  <div aria-label="Pairing code" className="my-2 font-mono text-[22px] font-semibold tracking-[0.3em]">{code.slice(0, 3)} {code.slice(3)}</div>
);

/** This device joins by comparing a code with a device that already syncs. Started by Join's button, never on mount. */
function PairNew({ row, onDone }: { row: SyncWorkspace; onDone: () => void }) {
  const [step, setStep] = useState<{ state?: string; code?: string; error?: string }>({ state: 'waiting' });
  const [confirmed, setConfirmed] = useState(false);
  usePoll(step.state === 'waiting' || step.state === 'compare', () => api().pairNew(row.path, 'poll'), (r) => {
    if (!r.success) setStep({ error: r.error });
    else if (r.state === 'added' || r.state === 'cancelled') onDone();
    else setStep({ state: r.state, code: r.code });
  });
  const cancel = () => { void api().pairNew(row.path, 'cancel').finally(onDone); };
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3 text-xs text-[var(--ink-secondary)]" data-sync-pair-new={step.state ?? 'error'}>
      {step.error && <p role="alert" className="text-[var(--danger)]">{step.error}</p>}
      {step.state === 'waiting' && <p>On a device that already syncs this workspace, open Settings → Sync and choose <b>Add a device…</b>. Waiting for it…</p>}
      {step.state === 'compare' && step.code && (confirmed
        ? <p>Code confirmed here. Confirm it on your other device too; this one joins as soon as it does.</p>
        : <>
            <p>Check that your other device shows the same code:</p>
            <Code code={step.code} />
            <div className="flex gap-2">
              <Button size="sm" onClick={() => { setConfirmed(true); void api().pairNew(row.path, 'confirm'); }}>The codes match</Button>
              <Button size="sm" variant="outline" onClick={cancel}>They don't — cancel</Button>
            </div>
          </>)}
      {(step.state !== 'compare' || confirmed) && <Button className="mt-2" size="sm" variant="outline" onClick={cancel}>Cancel</Button>}
    </div>
  );
}

/** A device that already syncs adds a new one, after comparing codes. */
function AddDevice({ row, onClose }: { row: SyncWorkspace; onClose: () => void }) {
  const [requests, setRequests] = useState<Array<{ sid: string; label: string }>>([]);
  const [pairing, setPairing] = useState<{ sid: string; label: string; code?: string } | null>(null);
  const [error, setError] = useState('');
  usePoll(!pairing, () => api().pairAdd(row.path, 'list'), (r) => { if (r.success) setRequests(r.requests ?? []); else setError(r.error ?? ''); });
  usePoll(!!pairing && !pairing.code, () => api().pairAdd(row.path, 'poll', pairing!.sid), (r) => {
    if (!r.success) { setError(r.error ?? ''); setPairing(null); }
    else if (r.state === 'compare' && r.code) setPairing((p) => p && { ...p, code: r.code });
  });
  const accept = (req: { sid: string; label: string }) => {
    setError('');
    void api().pairAdd(row.path, 'accept', req.sid).then((r) => r.success ? setPairing(req) : setError(r.error ?? ''));
  };
  const finish = (approve: boolean) => {
    const sid = pairing!.sid;
    void api().pairAdd(row.path, approve ? 'approve' : 'cancel', sid).then((r) => { if (!r.success) setError(r.error ?? ''); setPairing(null); if (r.success && approve) onClose(); });
  };
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3 text-xs text-[var(--ink-secondary)]" data-sync-add-device>
      {!pairing && (requests.length
        ? <ul className="space-y-1">{requests.map((req) => (
            <li key={req.sid} className="flex items-center justify-between gap-2"><span>{req.label} wants to join</span>
              <span className="flex gap-1">
                <Button size="sm" variant="outline" onClick={() => accept(req)}>Pair</Button>
                <Button size="sm" variant="ghost" onClick={() => void api().pairAdd(row.path, 'cancel', req.sid)}>Dismiss</Button>
              </span></li>))}</ul>
        : <p>On the new device, open Settings → Sync, choose <b>Join…</b>, then <b>Pair with a device that already syncs</b> and pick this sync folder. It appears here.</p>)}
      {pairing && !pairing.code && <p>Waiting for {pairing.label}…</p>}
      {pairing?.code && <>
        <p>Does {pairing.label} show the same code?</p>
        <Code code={pairing.code} />
        <div className="flex gap-2">
          <Button size="sm" onClick={() => finish(true)}>The codes match — add it</Button>
          <Button size="sm" variant="outline" onClick={() => finish(false)}>They don't — cancel</Button>
        </div>
      </>}
      {error && <p role="alert" className="mt-2 text-[var(--danger)]">{error}</p>}
      {!pairing?.code && <Button className="mt-2" size="sm" variant="outline" onClick={() => { if (pairing) void api().pairAdd(row.path, 'cancel', pairing.sid); onClose(); }}>Close</Button>}
    </div>
  );
}

type DeviceRow = { deviceId: string; label: string; active: boolean; self: boolean };

/** The workspace's devices; removing one moves every other device to a new key. */
function Devices({ row, onClose }: { row: SyncWorkspace; onClose: () => void }) {
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [removing, setRemoving] = useState<DeviceRow | null>(null);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => {
    void api().devices(row.path).then((r) => { if (r.success) setDevices(r.devices ?? []); else setError(r.error ?? ''); });
  }, [row.path]);
  useEffect(load, [load]);
  const remove = () => {
    if (!removing) return;
    setBusy(true); setError('');
    void api().removeDevice(row.path, removing.deviceId, key).then((r) => {
      setBusy(false);
      if (!r.success) { setError(r.error ?? 'The device was not removed.'); return; }
      setRemoving(null); setKey(''); load();
    });
  };
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3 text-xs text-[var(--ink-secondary)]" data-sync-devices>
      {devices === null ? <p>Loading devices…</p> : (
        <ul className="space-y-1">{devices.map((d) => (
          <li key={d.deviceId} className="flex items-center justify-between gap-2" data-sync-device={d.label}>
            <span className={cn(!d.active && 'line-through text-[var(--ink-muted)]')}>{d.label}{d.self && ' (this device)'}{!d.active && ' — removed'}</span>
            {d.active && !d.self && <Button size="sm" variant="outline" onClick={() => { setRemoving(d); setError(''); }}>Remove…</Button>}
          </li>))}</ul>
      )}
      {removing && (
        <div className="mt-3 border-t border-[var(--divider)] pt-3">
          <p>
            Removing {removing.label} moves every other device to a new key, so it cannot read anything synced from now on.
            It keeps what it already has. To confirm, enter the recovery key.
          </p>
          <input aria-label="Recovery key to remove a device" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} autoComplete="off"
            className="mt-2 block w-full rounded-md border border-[var(--divider)] bg-transparent px-2 py-1 font-mono text-[13px]" />
          <div className="mt-2 flex gap-2">
            <Button size="sm" disabled={busy || !key} onClick={remove}>Remove {removing.label}</Button>
            <Button size="sm" variant="outline" onClick={() => { setRemoving(null); setKey(''); }}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[var(--danger)]">{error}</p>}
      {adding ? <AddDevice row={row} onClose={() => { setAdding(false); load(); }} /> : (
        <div className="mt-2 flex gap-2">
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>Add a device…</Button>
          <Button size="sm" variant="outline" onClick={onClose}>Close</Button>
        </div>
      )}
    </div>
  );
}

function Join({ row, run, onClose, store }: { row: SyncWorkspace; run: (task: () => Promise<SyncResult>) => void; onClose: () => void; store?: StoreTarget }) {
  const [key, setKey] = useState('');
  const [pair, setPair] = useState(false);
  const [pairError, setPairError] = useState('');
  if (pair) return <PairNew row={row} onDone={() => { setPair(false); onClose(); }} />;
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3">
      <label className="block text-xs text-[var(--ink-secondary)]">
        The recovery key from the device that set sync up
        <input aria-label="Recovery key to join with" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} autoComplete="off"
          className="mt-1 block w-full rounded-md border border-[var(--divider)] bg-transparent px-2 py-1 font-mono text-[13px]" />
      </label>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => run(() => api().join(row.path, key, store))}>{store ? 'Join through this store' : 'Choose the sync folder and join'}</Button>
        <Button size="sm" variant="outline" onClick={() => {
          // Started here, once per click (never on mount): main asks for the folder (or takes the chosen store) and posts the request.
          setPairError('');
          void api().pairNew(row.path, 'start', store).then((r) => { if (r.success) setPair(true); else if (r.error) setPairError(r.error); });
        }}>Pair with a device that already syncs</Button>
        <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
      </div>
      {pairError && <p role="alert" className="mt-2 text-xs text-[var(--danger)]">{pairError}</p>}
    </div>
  );
}

function ProviderConflicts({ row, reload }: { row: SyncWorkspace; reload: () => void }) {
  const [comparison, setComparison] = useState<Awaited<ReturnType<ReturnType<typeof api>['providerCompare']>>['comparison']>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const compare = (copy: string) => {
    setError(''); setBusy(true);
    void api().providerCompare(row.path, copy).then((r) => { setComparison(r.comparison); setError(r.error ?? ''); }).finally(() => setBusy(false));
  };
  const keep = (choice: 'mine' | 'theirs' | 'both') => {
    if (!comparison) return;
    setBusy(true); setError('');
    void api().providerResolve(row.path, comparison.copy, comparison.original, choice, comparison.mineHash, comparison.theirsHash).then((r) => {
      if (r.success) { setComparison(undefined); reload(); } else setError(r.error ?? 'Could not resolve conflict.');
    }).finally(() => setBusy(false));
  };
  if (!row.providerConflicts.length && !comparison) return null;
  return <div className="mt-2 text-xs" data-provider-conflicts>
    <p>Provider conflict copies:</p>
    <ul>{row.providerConflicts.map((copy) => <li key={copy} className="mt-1 flex items-center gap-2"><span className="break-all font-mono">{copy}</span><Button size="sm" variant="outline" disabled={busy} onClick={() => compare(copy)}>Compare</Button></li>)}</ul>
    {comparison && <div className="mt-2 rounded-md border border-[var(--divider)] p-2">
      <div className="grid gap-2 md:grid-cols-2">
        {[['Mine', comparison.original, comparison.mine], ['Theirs', comparison.copy, comparison.theirs]].map(([label, name, text]) => <section key={label}><h4 className="break-all font-medium">{label}: {name}</h4><pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--surface-hover)] p-2">{text}</pre></section>)}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => keep('mine')}>Keep mine</Button>
        <Button size="sm" disabled={busy} onClick={() => keep('theirs')}>Keep theirs</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => keep('both')}>Keep both</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setComparison(undefined)}>Cancel</Button>
      </div>
    </div>}
    {error && <p role="alert" className="mt-1 text-[var(--danger)]">{error}</p>}
  </div>;
}

function Details({ row, run }: { row: SyncWorkspace; run: (task: () => Promise<SyncResult>) => void }) {
  const report = row.status?.report;
  // Every conflict copy still in the workspace, not only the ones the last pass made.
  const conflicts = row.status?.conflictFiles ?? report?.conflicts ?? [];
  const mass = report?.massChange;
  return (
    <>
      {row.storeKind === 'plain-drive' && <p className="mt-2 text-xs text-[var(--ink-secondary)]">Read-only import from Google Drive</p>}
      {mass && row.status?.state === 'approval-required' && (
        <div className="mt-2 rounded-md border border-[var(--divider)] p-2 text-xs" data-sync-approval>
          <p>This pass would change or remove {mass.paths.length} files:</p>
          <ul className="mt-1 max-h-32 overflow-y-auto font-mono text-[var(--ink-secondary)]">{mass.paths.slice(0, 200).map((p) => <li key={p}>{p}</li>)}</ul>
          <Button className="mt-2" size="sm" onClick={() => run(() => api().approve(row.path, mass.token))}>Apply these changes</Button>
        </div>
      )}
      {row.status?.state === 'alarm' && !isFolderKind(row.storeKind) && (
        <p className="mt-2 text-xs text-[var(--ink-secondary)]">
          Neuron stopped syncing in both directions because the sync folder looked tampered with or rolled back.
          Check the folder (and its other devices) first.{' '}
          <button type="button" className="interactive underline" onClick={() => run(() => api().clearAlarm(row.path))}>I've checked; resume</button>
        </p>
      )}
      {!!conflicts.length && (
        <details className="mt-2 text-xs" data-sync-conflict-list><summary>{conflicts.length} conflict {conflicts.length === 1 ? 'copy' : 'copies'} in the workspace: both versions were kept. Compare them, keep what you want, delete the copy.</summary>
          <ul className="mt-1 font-mono text-[var(--ink-secondary)]">{conflicts.map((p) => <li key={p}>{p}</li>)}</ul>
        </details>
      )}
      {!!report?.notSynced.length && (
        <details className="mt-2 text-xs"><summary>{report.notSynced.length} not synced</summary>
          <ul className="mt-1 text-[var(--ink-secondary)]">{report.notSynced.slice(0, 500).map((n) => <li key={n.path}><span className="font-mono">{n.path}</span> — {n.reason}</li>)}</ul>
        </details>
      )}
    </>
  );
}

/** The Sync section of the Settings window. */
export default function SyncPage({ syncAvailable }: { syncAvailable: boolean }) {
  const [rows, setRows] = useState<SyncWorkspace[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [joining, setJoining] = useState<string | null>(null);
  const [listing, setListing] = useState<string | null>(null);
  // Per workspace: the store kind chosen, and what was typed for it so far.
  const [picks, setPicks] = useState<Record<string, StorePick | undefined>>({});
  const setPick = (dir: string, patch: Partial<StorePick>) => setPicks((p) => ({ ...p, [dir]: { ...(p[dir] ?? FRESH), ...patch } }));
  const reload = useCallback(() => { void (syncAvailable ? api().list() : api().providerList()).then(setRows); }, [syncAvailable]);
  useEffect(() => { reload(); const off = api().onChanged(reload); const timer = setInterval(reload, 5000); return () => { off(); clearInterval(timer); }; }, [reload]);

  const runFor = (dir: string) => (task: () => Promise<SyncResult>) => {
    setErrors((e) => ({ ...e, [dir]: '' }));
    void task().then((result) => {
      if (result.error) setErrors((e) => ({ ...e, [dir]: result.error! }));
      if (result.success) setJoining(null);
      reload();
    });
  };

  if (!rows.length) return <p className="text-sm text-[var(--ink-secondary)]">Add a workspace first; then it can sync here.</p>;
  return (
    <div>
      <p className="mb-4 text-[13px] leading-5 text-[var(--ink-secondary)]">
        Open a folder already synced by your provider, or connect a cloud folder here. Plain folders store readable files and names. Private sync stores are end-to-end encrypted.
      </p>
      <ul aria-label="Sync" className="divide-y divide-[var(--divider)] overflow-hidden rounded-md border border-[var(--divider)]">
        {rows.map((row) => {
          const run = runFor(row.path);
          const line = statusLine(row);
          const pick = picks[row.path] ?? FRESH;
          const target = targetOf(pick);
          const cloud = cloudKind(pick.kind);
          const choosing = syncAvailable && !row.store && !row.pending && !row.missing;
          return (
            <li key={row.path} data-sync-row={row.path} data-sync-state={row.store ? row.status?.state ?? 'closed' : row.pending ? 'pending' : 'off'} className="px-3 py-2.5">
              <div className="flex min-h-[36px] items-center gap-3">
                <FolderSync className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">{row.name}</div>
                  {row.store
                    ? <div className={cn('text-xs', line.tone === 'warn' ? 'text-[var(--danger)]' : line.tone === 'ok' ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink-muted)]')} data-sync-status>{line.text}</div>
                    : <div className="text-xs text-[var(--ink-muted)]">Not synced</div>}
                  {row.store && <div className="truncate font-mono text-xs text-[var(--ink-muted)]" title={row.store}>{row.store}</div>}
                </div>
                <div className="flex shrink-0 gap-1">
                  {row.store ? (
                    <>
                      {row.open && <Button size="sm" variant="outline" onClick={() => run(() => api().now(row.path))}>Sync now</Button>}
                      {row.open && !isFolderKind(row.storeKind) && <Button size="sm" variant="outline" onClick={() => setListing(row.path)}>Devices…</Button>}
                      <Button size="sm" variant="outline" onClick={() => run(() => api().disable(row.path))}>Turn off</Button>
                    </>
                  ) : syncAvailable && !row.pending && !row.missing && (
                    <>
                      {!isFolderKind(pick.kind) && <Button size="sm" variant="outline" onClick={() => run(() => api().setup(row.path, target))}>Set up sync…</Button>}
                      {!isFolderKind(pick.kind) && <Button size="sm" variant="outline" onClick={() => setJoining(row.path)}>Join…</Button>}
                    </>
                  )}
                </div>
              </div>
              {row.status?.warning && <p className="mt-1 flex items-center gap-1 text-xs text-[var(--ink-secondary)]"><AlertTriangle className="h-3 w-3 shrink-0" />{row.status.warning}</p>}
              {choosing && (
                <div role="radiogroup" aria-label="Sync through" className="mt-2 grid gap-2 text-xs text-[var(--ink-secondary)]">
                  {STORE_GROUPS.map(({ label, kinds }) => (
                    <div key={label} className="grid gap-1">
                      <span className="font-medium">{label}</span>
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        {kinds.map(([kind, name]) => (
                          <label key={kind} className="flex items-center gap-1"><input type="radio" name={row.path} checked={pick.kind === kind} onChange={() => { setJoining(null); setPick(row.path, { kind }); }} />{name}</label>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {choosing && pick.kind === 'webdav' && <WebDavSetup row={row} run={run} />}
              {choosing && cloud && <SyncCloudFolder key={cloud} row={row} kind={cloud} connect={api().connectPlainCloud} onChange={reload} />}
              {choosing && pick.kind === 's3' && <S3Setup row={row} fields={pick.s3} onFields={(s3) => setPick(row.path, { s3 })} />}
              {choosing && isOAuth(pick.kind) && (
                <OAuthSetup key={pick.kind} row={row} kind={pick.kind} clientId={pick.clientId} onClientId={(clientId) => setPick(row.path, { clientId })} />
              )}
              {choosing && pick.kind === 'neuron' && <NeuronSetup row={row} fields={pick.neuron} onFields={(neuron) => setPick(row.path, { neuron })} />}
              {row.storeKind === 's3' && <S3Setup row={row} />}
              {isOAuth(row.storeKind) && <OAuthSetup row={row} kind={row.storeKind} />}
              {row.pending && <RecoveryKey row={row} run={run} />}
              {joining === row.path && !row.store && <Join row={row} run={run} store={target} onClose={() => setJoining(null)} />}
              {listing === row.path && row.store && row.open && <Devices row={row} onClose={() => setListing(null)} />}
              {row.store && <Details row={row} run={run} />}
              <ProviderConflicts row={row} reload={reload} />
              {errors[row.path] && <p role="alert" className="mt-2 text-xs text-[var(--danger)]">{errors[row.path]}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

import { useState } from 'react';
import type { NeuronTarget, SyncWorkspace } from '../../electron.d';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { Field } from './SyncS3';

// A self-hosted Neuron Server in the Settings window's Sync section. Nothing is
// filled in. The one-time enrolment token goes one way, to main, and is cleared
// here once used; the device's own key signs every request after that.

export interface NeuronFields { endpoint: string; spkiPin: string }
export const EMPTY_NEURON: NeuronFields = { endpoint: '', spkiPin: '' };
export const neuronTarget = (f: NeuronFields): NeuronTarget => ({ kind: 'neuron', endpoint: f.endpoint, spkiPin: f.spkiPin });

const api = () => window.electronAPI.sync;

/** Server address, optional pin, enrolment and "Test connection". */
export function NeuronSetup({ row, fields, onFields }: { row: SyncWorkspace; fields: NeuronFields; onFields: (f: NeuronFields) => void }) {
  const [token, setToken] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof NeuronFields) => (v: string) => onFields({ ...fields, [key]: v });
  const act = (task: () => Promise<{ success: boolean; error?: string }>, ok: (r: { success: boolean; enrolled?: string }) => string) => {
    setBusy(true); setNote(null);
    void task().then((r) => { setBusy(false); setNote(r.success ? { ok: true, text: ok(r) } : { ok: false, text: r.error ?? 'That did not work.' }); });
  };
  const enroll = () => {
    const typed = token.trim();
    setToken(''); // used once: gone from this page whatever the answer
    act(() => api().neuronEnroll(row.path, neuronTarget(fields), typed), (r) => r.enrolled === 'already' ? 'This device was already enrolled.' : 'This device is enrolled with the server.');
  };
  return (
    <div className="mt-3 rounded-md border border-[var(--divider)] p-3" data-sync-neuron>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Server address" value={fields.endpoint} onChange={set('endpoint')} placeholder="https://…" />
        <Field label="Certificate pin (optional)" value={fields.spkiPin} onChange={set('spkiPin')} placeholder="base64 SHA-256 of the server key" />
        <div className="col-span-2"><Field label="Enrolment token" type="password" value={token} onChange={setToken} placeholder="One-time token from the server (neuron-server token)" /></div>
      </div>
      <p className="mt-2 text-xs leading-5 text-[var(--ink-secondary)]">
        Enrol this device once with a token from the server. The server stores only encrypted objects; it never sees a file name or a key.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || !token.trim() || !fields.endpoint.trim()} onClick={enroll}>Enrol this device</Button>
        <Button size="sm" variant="outline" disabled={busy || !fields.endpoint.trim()} onClick={() => act(() => api().storeTest(row.path, neuronTarget(fields)), () => 'Connection works: the server accepts this device.')}>Test connection</Button>
      </div>
      {note && <p role={note.ok ? 'status' : 'alert'} className={cn('mt-2 text-xs', note.ok ? 'text-[var(--ink-secondary)]' : 'text-[var(--danger)]')}>{note.text}</p>}
    </div>
  );
}

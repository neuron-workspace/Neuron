// Peer-to-peer sync (P4a). Each device's engine syncs against its own replica folder;
// replicate() copies the objects one side lacks to the other, never deleting or
// overwriting (objects are write-once), never touching mailbox/. Downloads pass an
// admission check first, so a peer cannot squat a write-once name with a forgery;
// the engine still verifies everything it reads. A peer can withhold or replay, not forge.
import { decodeUtf8 } from './codec';
import { commitHash, decodeCommit } from './format';
import { parsePublicIdentity } from './keys';
import { createNeuronServerStore, NeuronServerError, type NeuronDeviceSigner } from './neuron-server-store';
import type { Credentials } from './remote';
import { peerAgents } from './sync-network';
import { SyncError, validObjectName, type ObjectStore, type PeerConfig } from './types';
import type { PeerStatus } from '../../shared/sync-status';

/** Whether a downloaded (or uploaded-to-us) object may enter the replica. `read` gives its bytes. */
export type Accept = (name: string, read: () => Uint8Array) => boolean | Promise<boolean>;

export interface ReplicateOptions {
  concurrency?: number;
  /** Per object. */
  maxBytes?: number;
  /** Names in either listing; past it the run stops. */
  maxNames?: number;
  /** Bytes downloaded in one run. */
  maxTotalBytes?: number;
  accept?: Accept;
}
export interface ReplicateResult { uploaded: number; downloaded: number; refused: number }

const MIB = 1024 * 1024;
// Identities before the logs they sign, logs before checkpoints; blobs last.
const PHASES = [/^neuron-sync\.json$/, /^devices\//, /^keys\//, /^log\//, /^checkpoints\//, /^blobs\//];
/** One object the other side refused (too large, quota, forbidden): skipped, the run goes on. */
const objectRefusal = (e: unknown) => (e instanceof SyncError && (e.code === 'size' || e.code === 'name'))
  || (e instanceof NeuronServerError && [400, 403, 409, 413].includes(e.status));

/** Copy complete, missing objects both ways with bounded concurrency. Resumable: a rerun copies what is still missing. */
export async function replicate(local: ObjectStore, remote: ObjectStore, opts: ReplicateOptions = {}): Promise<ReplicateResult> {
  const concurrency = opts.concurrency ?? 4, maxBytes = opts.maxBytes ?? 32 * MIB;
  const maxNames = opts.maxNames ?? 1_000_000, accept = opts.accept ?? (() => true);
  let budget = opts.maxTotalBytes ?? 4096 * MIB;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32 || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 32 * MIB
    || !Number.isSafeInteger(maxNames) || maxNames < 1 || !Number.isSafeInteger(budget) || budget < 0) throw new SyncError('size', 'Invalid replication limits');
  const listing = async (store: ObjectStore) => {
    const names: unknown = await store.list('');
    if (!Array.isArray(names) || names.length > maxNames || names.some((name) => typeof name !== 'string' || !validObjectName(name))) throw new SyncError('name', 'Invalid peer listing');
    return new Set((names as string[]).filter((name) => !name.startsWith('mailbox/')));
  };
  const [ours, theirs] = await Promise.all([listing(local), listing(remote)]);
  const counts: ReplicateResult = { uploaded: 0, downloaded: 0, refused: 0 };
  const copy = async (name: string, from: ObjectStore, to: ObjectStore, down: boolean) => {
    let bytes: Uint8Array | null;
    try { bytes = await from.get(name, maxBytes); } catch (e) { if (objectRefusal(e)) { counts.refused++; return; } throw e; }
    if (!bytes || bytes.byteLength > maxBytes) { counts.refused++; return; }
    if (down) {
      if (bytes.byteLength > budget) { counts.refused++; return; }
      budget -= bytes.byteLength;
      const got = bytes;
      if (!await accept(name, () => got)) { counts.refused++; return; }
    }
    let result: 'created' | 'exists';
    try { result = await to.putOnce(name, bytes); } catch (e) { if (objectRefusal(e)) { counts.refused++; return; } throw e; }
    if (result === 'created') counts[down ? 'downloaded' : 'uploaded']++;
  };
  for (const phase of PHASES) {
    const jobs = [
      ...[...ours].filter((n) => phase.test(n) && !theirs.has(n)).map((name) => ({ name, down: false })),
      ...[...theirs].filter((n) => phase.test(n) && !ours.has(n)).map((name) => ({ name, down: true })),
    ];
    let next = 0, failure: unknown = null;
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (failure === null && next < jobs.length) {
        const job = jobs[next++];
        try { await (job.down ? copy(job.name, remote, local, true) : copy(job.name, local, remote, false)); } catch (e) { failure ??= e; }
      }
    }));
    if (failure !== null) throw failure;
  }
  return counts;
}

/**
 * Admission for objects from a peer: names the engine can check without content keys are
 * checked here (manifest, a device identity, a commit signed by that identity at its own
 * position, a checkpoint at its hash). Envelopes and blobs need keys the engine holds per
 * commit: they go in unchecked and the engine verifies them on read (a bad one alarms).
 */
export function peerAdmission(local: ObjectStore, credentials: Credentials): Accept {
  return async (name, read) => {
    try {
      if (name.startsWith('mailbox/') || !validObjectName(name)) return false;
      if (name === 'neuron-sync.json') {
        const m = JSON.parse(decodeUtf8(read())) as { format?: unknown; version?: unknown; workspaceId?: unknown };
        return m.format === 'neuron-sync' && m.version === 1 && m.workspaceId === credentials.workspaceId;
      }
      const [kind, id, rest] = name.split('/');
      if (kind === 'devices') return parsePublicIdentity(decodeUtf8(read())).deviceId === id.slice(0, -5);
      if (kind === 'checkpoints') return commitHash(read()) === id.slice(0, -2);
      if (kind !== 'log') return true;
      const identity = await local.get(`devices/${id}.json`, 512);
      if (!identity) return false; // retried next run, once the identity is here
      const signer = parsePublicIdentity(decodeUtf8(identity));
      decodeCommit(read(), { workspaceId: credentials.workspaceId, signPublicKey: signer.signPublicKey, workspaceKeyForEpoch: (e) => credentials.keys.get(e), seq: Number(rest.slice(0, -2)) });
      return true;
    } catch { return false; }
  };
}

const stores = new Map<string, ObjectStore>();
/** A peer's signed, pinned TLS store. One try, short connect: an offline peer must not hold a pass. */
export function peerStore(peer: PeerConfig, signer: NeuronDeviceSigner, connectMs = 3000): ObjectStore {
  const key = JSON.stringify([peer.host, peer.port, peer.spki, peer.certificatePem, signer.deviceId]);
  let store = stores.get(key);
  if (!store) {
    const host = peer.host.includes(':') ? `[${peer.host}]` : peer.host;
    store = createNeuronServerStore({ endpoint: `https://${host}:${peer.port}` }, signer, { agents: peerAgents(peer.spki, peer.certificatePem, { connectMs, idleMs: 30_000 }), retry: { attempts: 1 }, maxListNames: 1_000_000 });
    stores.set(key, store);
  }
  return store;
}

export interface PeerRound {
  signer: NeuronDeviceSigner;
  accept: Accept;
  /** Active device ids of the verified registry, or null before the first verified pass. */
  active: Set<string> | null;
  connectMs?: number;
}

/** One replication round with every configured peer, one at a time. Never throws: an offline peer is a status. */
export async function replicateWithPeers(local: ObjectStore, peers: PeerConfig[], round: PeerRound): Promise<PeerStatus[]> {
  const out: PeerStatus[] = [];
  for (const peer of peers) {
    const base = { deviceId: peer.deviceId, uploaded: 0, downloaded: 0, refused: 0 };
    if (peer.deviceId === round.signer.deviceId || (round.active && !round.active.has(peer.deviceId))) {
      out.push({ ...base, state: 'skipped', reason: 'Not an active device of this workspace.' });
      continue;
    }
    try {
      out.push({ ...base, state: 'ok', ...await replicate(local, peerStore(peer, round.signer, round.connectMs), { accept: round.accept }) });
    } catch (e) {
      out.push({ ...base, state: 'offline', reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** A status line for peers that could not be reached, or undefined when all were. */
export function peerReason(peers: PeerStatus[]): string | undefined {
  const offline = peers.filter((p) => p.state === 'offline');
  return offline.length ? `Synced locally; ${offline.length} of ${peers.length} peer${peers.length === 1 ? '' : 's'} not reachable.` : undefined;
}

// Entry point of the sync utility process (D41): crypto and the store live here.
// One process per workspace. It never touches the workspace: reads and writes go
// to main as `io` requests. Keys arrive from main in memory and are never written
// here. No electron import; the port is utilityProcess's parentPort, or a Node
// fork's IPC channel in the tests.
import { fromHex, toHex } from './codec';
import { SyncEngine, type SyncReport } from './engine';
import { FolderStore } from './folder-store';
import { parseIgnore } from './ignore';
import { formatRecoveryKey, generateDeviceKeys, generateRecoveryKey, generateWorkspaceKey, parseRecoveryKey, type DeviceKeys } from './keys';
import { cancelPairing, existingDeviceAccept, existingDeviceApprove, existingDeviceStep, newDeviceHello, newDeviceStep, pairRequests } from './pairing';
import { createRemote, joinWithRecoveryKey, type Credentials } from './remote';
import { staleTag, type DeviceHex, type FromWorker, type IoOp, type OpenArgs, type Port, type ToWorker } from './rpc';
import { createNeuronServerStore, deviceSigner, enrollNeuronServer } from './neuron-server-store';
import { createS3Store, probeS3Store, type S3Store } from './s3-store';
import { createOAuthStore, type AccessToken } from './rest-stores';
import type { NeuronServerStoreConfig, OAuthStoreConfig, ObjectStore, PeerConfig, StoreSpec } from './types';
import { peerAdmission, peerReason, replicateWithPeers } from './peer-replica';
import { initSodium } from './sodium';
import { StateStore } from './state-store';
import { SyncError, type WorkspaceIO } from './types';

/** OAuth stores ask main for their access token (memory only here); `stale` asks for a refresh. */
type TokenSource = (config: OAuthStoreConfig) => AccessToken;
// The last remote store is kept, so repeated calls (pairing polls) reuse one DNS answer and its connections.
let lastRemote: { key: string; store: ObjectStore } | null = null;
function remote(spec: Extract<StoreSpec, { kind: 's3' | 'graph' | 'dropbox' | 'drive' }>, token: TokenSource): ObjectStore {
  const key = JSON.stringify(spec);
  // Not destroyed when replaced: an open engine may still be using it.
  if (lastRemote?.key !== key) lastRemote = { key, store: spec.kind === 's3' ? createS3Store(spec.config, spec.credentials) : createOAuthStore(spec.config, token(spec.config)) };
  return lastRemote.store;
}
// A Neuron Server signs every request with the device key, so it is opened per device.
let lastServer: { key: string; store: ObjectStore } | null = null;
function neuron(spec: Extract<StoreSpec, { kind: 'neuron' }>, device: DeviceKeys | undefined): ObjectStore {
  if (!device) throw new SyncError('state', 'A Neuron Server store needs this device\'s key');
  const key = JSON.stringify([spec.config.endpoint, spec.config.spkiPin ?? null, device.deviceId]);
  if (lastServer?.key !== key) lastServer = { key, store: createNeuronServerStore(spec.config, deviceSigner(device)) };
  return lastServer.store;
}
/** One factory for every store the worker opens: a folder or peer replica, S3 (the SDK loads only here, D40), OneDrive, Dropbox or a Neuron Server. */
const openStoreWith = (spec: StoreSpec, token: TokenSource, device?: DeviceKeys): ObjectStore =>
  typeof spec === 'string' ? new FolderStore(spec) : spec.kind === 'peer' ? new FolderStore(spec.config.replica)
    : spec.kind === 'neuron' ? neuron(spec, device) : remote(spec, token);
/** For a new or joined store: S3 must honour conditional writes before anything is written. */
async function setupStoreWith(spec: StoreSpec, token: TokenSource, device: DeviceKeys): Promise<ObjectStore> {
  const store = openStoreWith(spec, token, device);
  if (typeof spec !== 'string' && spec.kind === 's3') await probeS3Store(store as S3Store);
  return store;
}

const deviceToHex = (d: DeviceKeys): DeviceHex => ({
  deviceId: d.deviceId, boxPub: toHex(d.boxPublicKey), boxPriv: toHex(d.boxPrivateKey),
  signPub: toHex(d.signPublicKey), signPriv: toHex(d.signPrivateKey),
});
const deviceFromHex = (d: DeviceHex): DeviceKeys => ({
  deviceId: d.deviceId, boxPublicKey: fromHex(d.boxPub, 32), boxPrivateKey: fromHex(d.boxPriv, 32),
  signPublicKey: fromHex(d.signPub, 32), signPrivateKey: fromHex(d.signPriv, 64),
});
const credentialsOut = (c: Credentials) => ({ workspaceId: c.workspaceId, keys: [...c.keys].map(([e, k]) => [e, toHex(k)] as [number, string]) });

export function serve(port: Port): void {
  let engine: SyncEngine | null = null;
  let opened: { store: ObjectStore; device: DeviceKeys; credentials: Credentials; peers: PeerConfig[] | null } | null = null;
  /** A peer store: copy with every peer before and after each pass (P4a). Offline peers are a status, never an error. */
  const peerRound = async () => {
    const o = need();
    if (!o.peers?.length) return [];
    const signers = engine?.activeSigners() ?? null;
    return replicateWithPeers(o.store, o.peers, { signer: deviceSigner(o.device), accept: peerAdmission(o.store, o.credentials), active: signers && new Set(signers.map((d) => d.deviceId)) });
  };
  const need = () => { if (!opened) throw new SyncError('state', 'Sync is not open'); return opened; };
  let nextIo = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const io = (op: IoOp, ...args: unknown[]): Promise<unknown> => new Promise((resolve, reject) => {
    const id = nextIo++;
    pending.set(id, { resolve, reject });
    port.postMessage({ kind: 'io', id, op, args } satisfies FromWorker);
  });
  const workspace: WorkspaceIO = {
    list: () => io('list') as ReturnType<WorkspaceIO['list']>,
    read: (p, max) => io('read', p, max) as ReturnType<WorkspaceIO['read']>,
    write: (p, bytes, label) => io('write', p, bytes, label) as ReturnType<WorkspaceIO['write']>,
    remove: (p) => io('remove', p) as ReturnType<WorkspaceIO['remove']>,
  };
  const token: TokenSource = (config) => (stale) => io('token', config, stale === undefined ? undefined : staleTag(stale)) as Promise<string>;
  const openStore = (spec: StoreSpec, device?: DeviceKeys) => openStoreWith(spec, token, device);
  const setupStore = (spec: StoreSpec, device: DeviceKeys) => setupStoreWith(spec, token, device);

  const methods: Record<string, (args: any) => Promise<unknown>> = {
    'new-device': async () => deviceToHex(generateDeviceKeys()),
    async create({ store, device, label }: { store: StoreSpec; device: DeviceHex; label: string }) {
      const recovery = generateRecoveryKey(), keys = deviceFromHex(device);
      const credentials = await createRemote(await setupStore(store, keys), keys, recovery, label);
      // Shown once, by main, in a window that loads no plugins (S1c).
      return { ...credentialsOut(credentials), recoveryKey: formatRecoveryKey(recovery) };
    },
    async join({ store, device, recoveryKey, label }: { store: StoreSpec; device: DeviceHex; recoveryKey: string; label: string }) {
      const keys = deviceFromHex(device);
      return credentialsOut(await joinWithRecoveryKey(await setupStore(store, keys), keys, parseRecoveryKey(recoveryKey), label));
    },
    async open(a: OpenArgs) {
      const device = deviceFromHex(a.device), store = openStore(a.store, device);
      const credentials = { workspaceId: a.workspaceId, keys: new Map(a.keys.map(([e, k]) => [e, fromHex(k, 32)])) };
      engine = new SyncEngine({ store, state: new StateStore(a.stateDir), workspace, device, ...credentials });
      opened = { store, device, credentials, peers: typeof a.store !== 'string' && a.store.kind === 'peer' ? a.store.config.peers : null };
      return true;
    },
    // Pairing, the new device's side: no engine yet, so the store and keys come with each call.
    async 'pair-hello'({ store, device, label, sid, nonce }: { store: StoreSpec; device: DeviceHex; label: string; sid: string; nonce: string }) {
      const keys = deviceFromHex(device);
      await newDeviceHello(await setupStore(store, keys), keys, label, sid, nonce);
      return true;
    },
    async 'pair-new-step'({ store, device, sid, nonce, confirmed }: { store: StoreSpec; device: DeviceHex; sid: string; nonce: string; confirmed: boolean }) {
      const keys = deviceFromHex(device);
      return newDeviceStep(openStore(store, keys), keys, sid, nonce, confirmed === true);
    },
    // Pairing, the side that already syncs: its open engine's store and keys.
    async 'pair-requests'() { return pairRequests(need().store); },
    async 'pair-accept'({ sid, nonce }: { sid: string; nonce: string }) { const o = need(); await existingDeviceAccept(o.store, o.device, sid, nonce); return true; },
    async 'pair-add-step'({ sid, nonce }: { sid: string; nonce: string }) {
      const o = need();
      const { reveal: _reveal, ...step } = await existingDeviceStep(o.store, o.device, sid, nonce);
      return step;
    },
    async 'pair-approve'({ sid, nonce }: { sid: string; nonce: string }) {
      const o = need();
      return existingDeviceApprove(o.store, o.device, o.credentials, sid, nonce, (op) => engine!.publishDeviceOps([op]));
    },
    async 'pair-cancel'({ store, device, sid }: { store?: StoreSpec; device?: DeviceHex; sid: string }) {
      await cancelPairing(store ? openStore(store, device ? deviceFromHex(device) : undefined) : need().store, sid);
      return true;
    },
    /** A pass, and any epoch keys it picked up (for main to keep; never shown to a page). */
    async sync({ ignore }: { ignore: string }): Promise<{ report: SyncReport; newKeys: Array<[number, string]> }> {
      if (!engine) throw new SyncError('state', 'Sync is not open');
      engine.setIgnore(parseIgnore(ignore).match);
      const before = await peerRound();
      const report = await engine.syncOnce();
      if (need().peers) {
        const after = await peerRound();
        report.peers = after.map((p, i) => ({ ...p, uploaded: p.uploaded + (before[i]?.uploaded ?? 0), downloaded: p.downloaded + (before[i]?.downloaded ?? 0) }));
        report.reason ??= peerReason(report.peers);
      }
      return { report, newKeys: engine.takeNewKeys().map(([e, k]) => [e, toHex(k)] as [number, string]) };
    },
    async devices() { if (!engine) throw new SyncError('state', 'Sync is not open'); return engine.devices(); },
    /** The listener's allowed set: active devices of the verified registry in the local replica (P4a). */
    async 'peer-devices'() {
      if (!engine) throw new SyncError('state', 'Sync is not open');
      if (!engine.activeSigners()) await engine.devices(); // a fresh worker: verify once
      return engine.activeSigners() ?? [];
    },
    /**
     * Settings' "Test connection": for S3 the setup check alone, nothing written that a listing
     * sees; for OneDrive, Dropbox or a Neuron Server one authorised (or signed) listing.
     * The store's exact refusal comes back.
     */
    async probe({ store, device }: { store: StoreSpec; device?: DeviceHex }) {
      if (typeof store === 'string') throw new SyncError('workspace', 'A folder cannot be tested.');
      if (store.kind !== 's3') { await openStore(store, device ? deviceFromHex(device) : undefined).list('devices/'); return true; }
      const probed = createS3Store(store.config, store.credentials);
      try { await probeS3Store(probed); } finally { probed.destroy(); }
      return true;
    },
    /** Enrol this device with a Neuron Server's one-time token. Only the public key goes. */
    async enroll({ config, token, device }: { config: NeuronServerStoreConfig; token: string; device: DeviceHex }) {
      const keys = deviceFromHex(device);
      return enrollNeuronServer(config, token, { deviceId: keys.deviceId, signPublicKey: keys.signPublicKey });
    },
    async 'new-key'() { return toHex(generateWorkspaceKey()); },
    async 'remove-device'({ deviceId, recoveryKey, epoch, key }: { deviceId: string; recoveryKey: string; epoch: number; key: string }) {
      if (!engine) throw new SyncError('state', 'Sync is not open');
      await engine.removeDevice(deviceId, parseRecoveryKey(recoveryKey), epoch, fromHex(key, 32));
      return true;
    },
    async approve({ token }: { token: string }) { if (!engine) throw new SyncError('state', 'Sync is not open'); await engine.approveMassChange(token); return true; },
    async 'clear-alarm'() { if (!engine) throw new SyncError('state', 'Sync is not open'); await engine.clearAlarm(); return true; },
  };

  port.onMessage(async (raw) => {
    const message = raw as ToWorker;
    if (message?.kind === 'io-result') {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(new SyncError((message.code as SyncError['code']) ?? 'wait', message.error ?? 'Workspace operation failed'));
      return;
    }
    if (message?.kind !== 'call' || !Object.hasOwn(methods, message.method)) return;
    try {
      await initSodium();
      port.postMessage({ kind: 'result', id: message.id, ok: true, value: await methods[message.method](message.args) } satisfies FromWorker);
    } catch (error) {
      port.postMessage({ kind: 'result', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies FromWorker);
    }
  });
}

// Started as a utility process (parentPort) or a Node fork (process.send).
const parent = (process as unknown as { parentPort?: { on(e: 'message', f: (m: { data: unknown }) => void): void; postMessage(m: unknown): void } }).parentPort;
if (parent) serve({ postMessage: (m) => parent.postMessage(m), onMessage: (f) => parent.on('message', (e) => f(e.data)) });
else if (process.send && process.env.NEURON_SYNC_WORKER === '1') serve({ postMessage: (m) => process.send!(m), onMessage: (f) => process.on('message', f) });

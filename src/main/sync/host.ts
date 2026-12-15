// The main-process side of sync for one workspace (D41). It starts the utility
// process, answers its workspace requests through WorkspaceIO (main stays the
// only writer), keeps the keys wrapped by the OS keychain under
// <userData>/sync/ (never in the workspace, never in settings.json), and decides
// when a pass runs. No electron import: main passes in the process spawner and
// the keychain codec.
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { decodeSecret, encodeSecret, noKeychainError, type EncryptedSecret, type SecretCodec } from '../secret-storage';
import { isConflictCopy, type SyncReport, type SyncStatus } from './status';
import type { DeviceHex, FromWorker, IoOp, IssuedAccessToken, OpenArgs, Port, ToWorker, WorkerMethod } from './rpc';
import { readPrivate, writePrivate } from './state-store';
import { SyncError, type NeuronServerStoreConfig, type OAuthStoreConfig, type PeerStoreConfig, type S3Credentials, type S3StoreConfig, type StoreSpec, type WorkspaceIO } from './types';

export interface WorkerProcess { port: Port; kill(): void; onExit(listener: () => void): void }

/** A folder path, or where an S3, OneDrive, Dropbox, Neuron Server or peer replica store is. Nothing secret. */
export type StoreLocation = string | S3StoreConfig | OAuthStoreConfig | NeuronServerStoreConfig | PeerStoreConfig;

/** Saved in the main-only `sync` settings key, per workspace folder. Nothing secret. */
export interface SyncConfig { workspaceId: string; store: StoreLocation; label: string }

export type { SyncStatus };

export interface HostDeps {
  spawn: () => WorkerProcess;
  io: WorkspaceIO;
  readIgnore: () => Promise<string>;
  userData: string;
  codec: SecretCodec;
  onStatus?: (status: SyncStatus) => void;
  /** Q19: a workspace already inside a OneDrive/Dropbox folder syncs twice. */
  warning?: string;
  now?: () => number;
  timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
  /** The keys for an S3 store, from main's credential storage (S2b). Sent to the worker in memory only. */
  s3Credentials?: (config: S3StoreConfig) => Promise<S3Credentials | null>;
  /** An OAuth store's access token, or null if signed out. A refused ref asks for a refresh. */
  oauthToken?: (config: OAuthStoreConfig, staleRef?: string) => Promise<IssuedAccessToken | null>;
}

export const SCHEDULE = { quietMs: 30_000, maxDelayMs: 5 * 60_000, rescanMs: 10 * 60_000 } as const;

/**
 * D45: LIST requests on S3 are billed, so an S3 store is never polled on a short
 * fixed timer. After window focus or a local edit the next passes come quickly,
 * doubling from burstMs, then settle at idleMs. A folder store keeps the plain rescan.
 */
export const S3_POLL = { burstMs: 15_000, idleMs: 5 * 60_000 } as const;
export const s3PollDelay = (step: number): number => Math.min(S3_POLL.idleMs, S3_POLL.burstMs * 2 ** Math.max(0, step));

/** A peer store replicates with its peers in every pass; the pass itself only reads a local folder. */
export const PEER_POLL_MS = 60_000;

const isHex = (v: unknown, chars: number) => typeof v === 'string' && new RegExp(`^[0-9a-f]{${chars}}$`).test(v);

const open = (secret: unknown, codec: SecretCodec): string => {
  const value = decodeSecret(secret, codec);
  if (value === null || typeof secret === 'string') throw new SyncError('state', 'A sync key could not be opened with this computer\'s keychain');
  return value;
};

export class SyncHost {
  private worker: WorkerProcess | null = null;
  private nextId = 1;
  private readonly calls = new Map<number, { worker: WorkerProcess; resolve: (v: any) => void; reject: (e: Error) => void }>();
  private status: SyncStatus = { state: 'starting' };
  private inFlight: Promise<SyncStatus> | null = null;
  private queued: Promise<SyncStatus> | null = null;
  private quiet: ReturnType<typeof setTimeout> | null = null;
  private rescan: ReturnType<typeof setTimeout> | null = null;
  private firstTouch: number | null = null;
  /** S3 only: passes since the last focus or edit, for the back-off. */
  private pollStep = 0;
  private lastPassAt: number | null = null;
  private stopped = false;
  /** What open needs; re-sent to a worker that was started after a crash. */
  private openArgs: OpenArgs | null = null;
  private opened: WorkerProcess | null = null;

  constructor(private readonly deps: HostDeps) {
    if (deps.warning) this.status.warning = deps.warning;
  }

  private get dir(): string { return path.join(this.deps.userData, 'sync'); }

  /** What the worker opens: the folder, or the S3 location with its keys. No keys, no store. */
  private async spec(store: StoreLocation): Promise<StoreSpec> {
    if (typeof store === 'string') return store;
    if (store.kind === 'neuron') return { kind: 'neuron', config: store };
    if (store.kind === 'peer') return { kind: 'peer', config: store };
    if (store.kind !== 's3') {
      if (!this.deps.oauthToken) throw new SyncError('state', 'Sign in to the sync store first.');
      return { kind: store.kind, config: store };
    }
    const credentials = await this.deps.s3Credentials?.(store);
    if (!credentials) throw new SyncError('state', 'The S3 access key is missing. Sync never falls back to other credentials on this computer.');
    return { kind: 's3', config: store, credentials };
  }
  private timers() { return this.deps.timers ?? globalThis; }
  private now() { return (this.deps.now ?? Date.now)(); }

  private spawn(): WorkerProcess {
    if (this.worker) return this.worker;
    const worker = this.deps.spawn();
    this.worker = worker;
    worker.port.onMessage((raw) => void this.receive(raw as FromWorker));
    worker.onExit(() => {
      if (this.worker === worker) this.worker = null;
      // Only the calls sent to this worker: a stop and restart can overlap its exit.
      for (const [id, call] of this.calls) if (call.worker === worker) { this.calls.delete(id); call.reject(new SyncError('wait', 'The sync process stopped')); }
    });
    return worker;
  }

  private async receive(message: FromWorker): Promise<void> {
    if (message?.kind === 'result') {
      const call = this.calls.get(message.id);
      if (!call) return;
      this.calls.delete(message.id);
      if (message.ok) call.resolve(message.value); else call.reject(new Error(message.error ?? 'Sync failed'));
      return;
    }
    if (message?.kind !== 'io') return;
    const reply = (m: Omit<Extract<ToWorker, { kind: 'io-result' }>, 'kind' | 'id'>) =>
      this.worker?.port.postMessage({ kind: 'io-result', id: message.id, ...m } satisfies ToWorker);
    const ops: Record<IoOp, (...a: any[]) => Promise<unknown>> = {
      list: () => this.deps.io.list(),
      read: (p, max) => this.deps.io.read(p, max),
      write: (p, bytes, label) => this.deps.io.write(p, bytes, label),
      remove: (p) => this.deps.io.remove(p),
      token: async (config: OAuthStoreConfig, staleRef?: unknown) => {
        if (!config || (config.kind !== 'graph' && config.kind !== 'dropbox' && config.kind !== 'drive')) throw new SyncError('state', 'Unknown sync store');
        const token = await this.deps.oauthToken?.(config, typeof staleRef === 'string' ? staleRef : undefined);
        if (!token) throw new SyncError('state', 'Sign in to the sync store first.');
        return token;
      },
    };
    if (!Object.hasOwn(ops, message.op) || !Array.isArray(message.args)) { reply({ ok: false, error: 'Unknown workspace operation', code: 'name' }); return; }
    try { reply({ ok: true, value: await ops[message.op](...message.args) }); }
    catch (error) { reply({ ok: false, error: error instanceof Error ? error.message : String(error), code: error instanceof SyncError ? error.code : 'wait' }); }
  }

  private call<T>(method: WorkerMethod, args: unknown = {}): Promise<T> {
    const worker = this.spawn();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { worker, resolve, reject });
      worker.port.postMessage({ kind: 'call', id, method, args } satisfies ToWorker);
    });
  }

  /** This installation's device keys, created once and wrapped by the OS keychain. */
  async device(): Promise<DeviceHex> {
    const file = path.join(this.dir, 'device.json');
    const saved = readPrivate(file) as { v?: number; deviceId?: string; boxPub?: string; signPub?: string; boxPriv?: EncryptedSecret; signPriv?: EncryptedSecret } | null;
    if (saved) {
      if (saved.v !== 1 || !isHex(saved.deviceId, 32) || !isHex(saved.boxPub, 64) || !isHex(saved.signPub, 64)) throw new SyncError('state', 'Sync device file is damaged');
      return { deviceId: saved.deviceId!, boxPub: saved.boxPub!, signPub: saved.signPub!, boxPriv: open(saved.boxPriv, this.deps.codec), signPriv: open(saved.signPriv, this.deps.codec) };
    }
    if (!this.deps.codec.available) throw new SyncError('state', noKeychainError(process.platform));
    const fresh = await this.call<DeviceHex>('new-device');
    writePrivate(file, { v: 1, deviceId: fresh.deviceId, boxPub: fresh.boxPub, signPub: fresh.signPub,
      boxPriv: encodeSecret(fresh.boxPriv, this.deps.codec), signPriv: encodeSecret(fresh.signPriv, this.deps.codec) });
    return fresh;
  }

  /**
   * keys.json: the epoch keys in use, and at most one `pending` key -- made for a
   * removal that has not been published yet. The pending key is never given to
   * the worker as a key in use: a removal that failed must not leave this device
   * holding a key for an epoch another device may later rotate to.
   */
  private saveKeys(workspaceId: string, keys: Array<[number, string]>, pending: [number, string] | null = this.loadKeyFile(workspaceId)?.pending ?? null): void {
    if (!isHex(workspaceId, 32)) throw new SyncError('state', 'Invalid workspace id');
    const newest = Math.max(0, ...keys.map(([e]) => e));
    const keep = pending && pending[0] > newest ? pending : null; // a pending key whose epoch is now held is spent
    writePrivate(path.join(this.dir, workspaceId, 'keys.json'), {
      v: 1, workspaceId, keys: keys.map(([e, k]) => [e, encodeSecret(k, this.deps.codec)]),
      ...(keep ? { pending: [keep[0], encodeSecret(keep[1], this.deps.codec)] } : {}),
    });
  }
  private loadKeyFile(workspaceId: string): { keys: Array<[number, string]>; pending: [number, string] | null } | null {
    const saved = readPrivate(path.join(this.dir, workspaceId, 'keys.json')) as { v?: number; workspaceId?: string; keys?: Array<[number, unknown]>; pending?: [number, unknown] } | null;
    if (!saved) return null;
    if (saved.v !== 1 || saved.workspaceId !== workspaceId || !Array.isArray(saved.keys)) throw new SyncError('state', 'Sync key file is damaged');
    const entry = ([e, k]: [number, unknown]): [number, string] => {
      if (!Number.isInteger(e) || e < 1) throw new SyncError('state', 'Sync key file is damaged');
      const hex = open(k, this.deps.codec);
      if (!isHex(hex, 64)) throw new SyncError('state', 'Sync key file is damaged');
      return [e, hex];
    };
    return { keys: saved.keys.map(entry), pending: Array.isArray(saved.pending) ? entry(saved.pending) : null };
  }
  private loadKeys(workspaceId: string): Array<[number, string]> {
    const file = this.loadKeyFile(workspaceId);
    if (!file || !file.keys.length) throw new SyncError('state', 'This workspace\'s sync keys are missing on this computer');
    return file.keys;
  }

  /** Start syncing this workspace to an empty folder. The recovery key is returned once, for the caller to show. */
  async create(store: StoreLocation, label: string): Promise<{ config: SyncConfig; recoveryKey: string }> {
    const device = await this.device();
    const made = await this.call<{ workspaceId: string; keys: Array<[number, string]>; recoveryKey: string }>('create', { store: await this.spec(store), device, label });
    this.saveKeys(made.workspaceId, made.keys);
    return { config: { workspaceId: made.workspaceId, store, label }, recoveryKey: made.recoveryKey };
  }

  /** Join a sync folder another device created, with its recovery key. */
  async join(store: StoreLocation, recoveryKey: string, label: string): Promise<SyncConfig> {
    const device = await this.device();
    const joined = await this.call<{ workspaceId: string; keys: Array<[number, string]> }>('join', { store: await this.spec(store), device, recoveryKey, label });
    this.saveKeys(joined.workspaceId, joined.keys);
    return { workspaceId: joined.workspaceId, store, label };
  }

  /** Settings' "Test connection": the S3 setup check with the saved key, or one listing of another store. Throws the exact refusal. */
  async probe(store: Exclude<StoreLocation, string>): Promise<void> {
    // A Neuron Server's requests are signed with this device's key; S3 needs none.
    const device = store.kind === 'neuron' ? await this.device() : undefined;
    await this.call('probe', { store: await this.spec(store), device });
  }

  /** Enrol this device with a Neuron Server, spending its one-time token. */
  async enroll(store: NeuronServerStoreConfig, token: string): Promise<'enrolled' | 'already'> {
    return this.call('enroll', { config: store, token, device: await this.device() });
  }

  // --- pairing (design §2.3). Nonces stay here in main between calls, so a
  // restarted worker cannot lose or leak them; the worker itself is stateless.

  private newPairing: { store: StoreLocation; label: string; sid: string; nonce: string; confirmed: boolean; started: number } | null = null;
  /** A join request that nobody answers is withdrawn after this long. */
  static readonly PAIRING_TIMEOUT_MS = 10 * 60_000;
  private readonly addPairings = new Map<string, string>();

  /** This device asks to join a sync folder another device already uses. */
  async pairNewStart(store: StoreLocation, label: string): Promise<void> {
    const device = await this.device();
    const sid = randomBytes(16).toString('hex'), nonce = randomBytes(32).toString('hex');
    await this.call('pair-hello', { store: await this.spec(store), device, label, sid, nonce });
    this.newPairing = { store, label, sid, nonce, confirmed: false, started: this.now() };
  }

  /** Where the join stands; once added, the keys are saved and the config comes back. */
  async pairNewPoll(): Promise<{ state: 'waiting' | 'cancelled' | 'compare' | 'added'; code?: string; config?: SyncConfig }> {
    const p = this.newPairing;
    if (!p) return { state: 'cancelled' };
    if (this.now() - p.started > SyncHost.PAIRING_TIMEOUT_MS) { await this.pairNewCancel(); return { state: 'cancelled' }; }
    const step = await this.call<{ state: 'waiting' | 'cancelled' | 'compare' | 'added'; code?: string; workspaceId?: string; keys?: Array<[number, string]> }>(
      'pair-new-step', { store: await this.spec(p.store), device: await this.device(), sid: p.sid, nonce: p.nonce, confirmed: p.confirmed });
    if (step.state === 'cancelled') this.newPairing = null;
    if (step.state !== 'added') return { state: step.state, code: step.code };
    this.saveKeys(step.workspaceId!, step.keys!);
    this.newPairing = null;
    return { state: 'added', config: { workspaceId: step.workspaceId!, store: p.store, label: p.label } };
  }

  /** The person saw the same code on both screens. */
  pairNewConfirm(): void { if (this.newPairing) this.newPairing.confirmed = true; }

  async pairNewCancel(): Promise<void> {
    const p = this.newPairing;
    this.newPairing = null;
    if (p) await this.call('pair-cancel', { store: await this.spec(p.store), device: await this.device(), sid: p.sid });
  }

  /** Devices asking to join through this workspace's sync folder. */
  async pairRequests(): Promise<Array<{ sid: string; label: string }>> { await this.ensureOpen(); return this.call('pair-requests'); }

  async pairAddAccept(sid: string): Promise<void> {
    await this.ensureOpen();
    const nonce = this.addPairings.get(sid) ?? randomBytes(32).toString('hex');
    await this.call('pair-accept', { sid, nonce });
    this.addPairings.set(sid, nonce);
  }

  async pairAddPoll(sid: string): Promise<{ state: 'waiting' | 'compare'; code?: string; label?: string }> {
    const nonce = this.addPairings.get(sid);
    if (!nonce) throw new SyncError('state', 'Start pairing with that device first');
    await this.ensureOpen();
    return this.call('pair-add-step', { sid, nonce });
  }

  /** The person saw the same code on both screens: add the device, then sync. */
  async pairAddApprove(sid: string): Promise<void> {
    const nonce = this.addPairings.get(sid);
    if (!nonce) throw new SyncError('state', 'Start pairing with that device first');
    await this.ensureOpen();
    await this.exclusive(() => this.call('pair-approve', { sid, nonce }));
    this.addPairings.delete(sid);
    void this.pass();
  }

  async pairAddCancel(sid: string): Promise<void> {
    this.addPairings.delete(sid);
    await this.ensureOpen();
    await this.call('pair-cancel', { sid });
  }

  /** Epoch keys learnt after a rotation: into keys.json, and into what a restarted worker is opened with. */
  private keepKeys(found: Array<[number, string]>): void {
    const args = this.openArgs;
    if (!args) return;
    const merged = new Map(args.keys);
    for (const [epoch, key] of found) merged.set(epoch, key);
    args.keys = [...merged].sort((x, y) => x[0] - y[0]);
    this.saveKeys(args.workspaceId, args.keys);
  }

  /** The workspace's devices, from the verified registry. */
  async devices(): Promise<{ epoch: number; devices: Array<{ deviceId: string; label: string; active: boolean; self: boolean }> }> {
    return this.exclusive(async () => { await this.ensureOpen(); return this.call('devices'); });
  }

  /** A peer listener's allowed devices: the verified registry's active devices and signing keys. */
  async peerDevices(): Promise<Array<{ deviceId: string; signPub: string }>> {
    return this.exclusive(async () => { await this.ensureOpen(); return this.call('peer-devices'); });
  }

  /**
   * Remove a device and rotate the key (owner option (a): the recovery key is typed).
   * The new key is saved here before the worker writes any envelope, and reused if a
   * crash interrupted an earlier attempt: envelopes are write-once.
   */
  async removeDevice(deviceId: string, recoveryKey: string): Promise<void> {
    await this.exclusive(async () => {
      await this.ensureOpen();
      const args = this.openArgs!;
      const { epoch } = await this.call<{ epoch: number }>('devices');
      const target = epoch + 1;
      // Reuse a pending key only for the same target epoch (a retry after a crash); the
      // engine also checks our own envelope for that epoch opens to it.
      const pending = this.loadKeyFile(args.workspaceId)?.pending;
      let key = pending && pending[0] === target ? pending[1] : undefined;
      if (!key) {
        key = await this.call<string>('new-key');
        this.saveKeys(args.workspaceId, args.keys, [target, key]); // saved before any envelope exists
      }
      await this.call('remove-device', { deviceId, recoveryKey, epoch: target, key });
      this.keepKeys([[target, key]]); // published: now a key in use
      this.recycle(); // the recovery key passed through this process's WASM memory
    });
    void this.pass();
  }

  /** Open the engine for a configured workspace and run the first pass. */
  async start(config: SyncConfig): Promise<void> {
    const args: OpenArgs = {
      store: await this.spec(config.store), stateDir: path.join(this.dir, config.workspaceId), workspaceId: config.workspaceId,
      device: await this.device(), keys: this.loadKeys(config.workspaceId), label: config.label,
    };
    this.openArgs = args;
    await this.ensureOpen();
    this.stopped = false;
    void this.pass();
  }

  /** The watcher saw a change: pass once things go quiet, but not later than maxDelayMs. */
  touch(): void {
    if (this.stopped) return;
    const t = this.timers();
    this.pollStep = 0;
    this.firstTouch ??= this.now();
    if (this.quiet) t.clearTimeout(this.quiet);
    const wait = Math.max(0, Math.min(SCHEDULE.quietMs, this.firstTouch + SCHEDULE.maxDelayMs - this.now()));
    this.quiet = t.setTimeout(() => { this.quiet = null; void this.pass(); }, wait);
  }

  /** An S3, OneDrive, Dropbox or Neuron Server store: polled through a remote listing (billed or rate limited), so on the D45 schedule. */
  private remote(): boolean { return !!this.openArgs && typeof this.openArgs.store !== 'string'; }

  /**
   * A window showing this workspace got focus: for an S3 store, a pass now and a new
   * burst. Focus within burstMs of the last pass only restarts the burst, so
   * switching windows back and forth does not multiply LIST requests.
   */
  focus(): void {
    if (this.stopped || !this.remote()) return;
    this.pollStep = 0;
    if (this.lastPassAt !== null && this.now() - this.lastPassAt < S3_POLL.burstMs) { this.schedule(); return; }
    void this.pass();
  }

  /** The next unprompted pass: the S3 back-off, or a folder store's rescan (the watcher can stop, design §3.5). */
  private schedule(): void {
    const t = this.timers();
    if (this.rescan) t.clearTimeout(this.rescan);
    this.rescan = null;
    if (this.stopped) return;
    const store = this.openArgs?.store;
    const delay = typeof store !== 'string' && store?.kind === 'peer' ? PEER_POLL_MS : this.remote() ? s3PollDelay(this.pollStep++) : SCHEDULE.rescanMs;
    this.rescan = t.setTimeout(() => void this.pass(), delay);
  }

  /** One pass now. Asked for while one runs, it runs once right after, and resolves with that one. */
  pass(): Promise<SyncStatus> {
    if (this.stopped) return Promise.resolve(this.status);
    if (this.inFlight) return this.queued ??= this.inFlight.then(() => { this.queued = null; return this.pass(); });
    this.inFlight = this.exclusive(() => this.run()).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async run(): Promise<SyncStatus> {
    this.firstTouch = null;
    this.lastPassAt = this.now();
    this.setStatus({ state: 'syncing' });
    try {
      await this.ensureOpen();
      const { report, newKeys } = await this.call<{ report: SyncReport; newKeys: Array<[number, string]> }>('sync', { ignore: await this.deps.readIgnore() });
      if (newKeys.length) this.keepKeys(newKeys);
      // ponytail: one extra listing per pass; fold into the engine's own listing if it ever shows up in a profile.
      const conflictFiles = (await this.deps.io.list()).map((f) => f.path).filter(isConflictCopy).slice(0, 500);
      this.setStatus({ state: report.status === 'synced' ? 'idle' : report.status, reason: report.reason, report, lastPass: this.now(), conflictFiles });
      // WASM memory cannot be wiped: after a pass that moved file contents, a fresh process next time.
      if (report.uploaded > 0 || report.applied.length > 0) this.recycle();
    } catch (error) {
      this.setStatus({ state: 'paused', reason: error instanceof Error ? error.message : String(error), lastPass: this.now() });
    } finally {
      this.schedule();
    }
    return this.status;
  }

  async approve(token: string): Promise<void> { await this.exclusive(async () => { await this.ensureOpen(); await this.call('approve', { token }); }); void this.pass(); }
  async clearAlarm(): Promise<void> { await this.exclusive(async () => { await this.ensureOpen(); await this.call('clear-alarm'); }); void this.pass(); }

  /**
   * One engine operation at a time: a pass, an approval, an alarm reset or a device add.
   * The engine refuses to overlap them, and passes start on timers, so a click must wait its turn.
   */
  private chain: Promise<unknown> = Promise.resolve();
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** End the worker so the OS reclaims its memory; the next call starts and opens a fresh one. */
  private recycle(): void {
    const worker = this.worker;
    this.worker = null;
    this.opened = null;
    worker?.kill();
  }

  /** The engine is open in the current worker: a worker started after a crash is opened again first. */
  private async ensureOpen(): Promise<void> {
    if (!this.openArgs) throw new SyncError('state', 'Sync is not open');
    const worker = this.spawn();
    if (this.opened === worker) return;
    await this.call('open', this.openArgs);
    this.opened = worker;
  }
  current(): SyncStatus { return this.status; }

  stop(): void {
    this.stopped = true;
    const t = this.timers();
    if (this.quiet) t.clearTimeout(this.quiet);
    if (this.rescan) t.clearTimeout(this.rescan);
    this.quiet = this.rescan = null;
    this.worker?.kill();
    this.worker = null;
    this.opened = null;
  }

  private setStatus(next: SyncStatus): void {
    this.status = { ...next, ...(this.deps.warning ? { warning: this.deps.warning } : {}) };
    this.deps.onStatus?.(this.status);
  }
}

export { WebDavRunner } from './webdav-runner';

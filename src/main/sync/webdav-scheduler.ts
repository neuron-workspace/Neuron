import type { SyncStatus } from '../../shared/sync-status';
import { isConflictCopy } from './status';

/** Owns one runner for the lifetime of an open workspace. */
export class WebDavScheduler {
  private readonly cancellation = new AbortController();
  private halted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private firstTouch: number | undefined;
  private step = 0;
  private inFlight: Promise<SyncStatus> | undefined;
  private queued: Promise<SyncStatus> | undefined;
  private status: SyncStatus = { state: 'starting' };

  constructor(private readonly deps: {
    run: (signal: AbortSignal) => Promise<void>;
    list: () => Promise<Array<{ path: string }>>;
    onStatus: (status: SyncStatus) => void;
    now?: () => number;
    timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
  }) {}
  private get stopped() { return this.cancellation.signal.aborted; }
  private get clock() { return this.deps.timers ?? globalThis; }
  private now() { return this.deps.now?.() ?? Date.now(); }
  start(): void { void this.pass(); }
  current(): SyncStatus { return this.status; }
  touch(): void {
    if (this.stopped || this.halted) return;
    this.step = 0;
    this.firstTouch ??= this.now();
    this.clock.clearTimeout(this.quiet);
    this.quiet = this.clock.setTimeout(() => { this.quiet = undefined; void this.pass(); }, Math.max(0, Math.min(30_000, this.firstTouch + 300_000 - this.now())));
  }
  focus(): void { if (!this.stopped && !this.halted) { this.step = 0; void this.pass(); } }
  pass(): Promise<SyncStatus> {
    if (this.stopped || this.halted) return Promise.resolve(this.status);
    if (this.inFlight) return this.queued ??= this.inFlight.then(() => { this.queued = undefined; return this.pass(); });
    this.clock.clearTimeout(this.timer);
    this.clock.clearTimeout(this.quiet);
    this.timer = this.quiet = undefined;
    this.firstTouch = undefined;
    this.inFlight = this.run().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  private async run(): Promise<SyncStatus> {
    this.setStatus({ ...this.status, state: 'syncing', reason: undefined });
    try {
      await this.deps.run(this.cancellation.signal);
      if (this.stopped) return this.status;
      const conflictFiles = (await this.deps.list()).map(f => f.path).filter(isConflictCopy).slice(0, 500);
      if (!this.stopped) this.setStatus({ state: 'idle', lastPass: this.now(), conflictFiles });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // A hard stop (the server key changed): no retry, no resume button; only setting up again clears it.
      if ((error as { hardStop?: unknown } | null)?.hardStop === true) this.halted = true;
      if (!this.stopped) this.setStatus({ ...this.status, state: this.halted ? 'alarm' : 'paused', reason, lastPass: this.now() });
    }
    if (!this.stopped && !this.halted) this.timer = this.clock.setTimeout(() => { this.timer = undefined; void this.pass(); }, Math.min(300_000, 15_000 * 2 ** Math.min(this.step++, 5)));
    return this.status;
  }
  async stop(): Promise<void> {
    this.cancellation.abort();
    this.clock.clearTimeout(this.timer);
    this.clock.clearTimeout(this.quiet);
    await this.inFlight?.catch(() => {});
  }
  private setStatus(status: SyncStatus): void { this.status = status; this.deps.onStatus(status); }
}

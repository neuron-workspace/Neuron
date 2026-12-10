import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { stageNotes, type PublishPreview } from '../publish-stage';
import { createTarget, type Deployment, type PublishTarget, type TargetAdapter } from './targets';
import { PublishTokenStore } from './tokens';
import { LOG_BUDGET, REF, logGrowth, readLog, writeLog, type LogEntry } from './log';
import { readPrivate, writePrivate } from '../../sync/state-store';
import { isLoopbackAddress } from '../../sync/sync-network';
import type { SecretCodec } from '../../secret-storage';

const kinds = ['cloudflare', 'netlify', 'vercel', 's3'] as const;
type Kind = typeof kinds[number];
const sameTarget = (a: PublishTarget, b: PublishTarget) => digest(a) === digest(b);
/** A provider's URL is shown and copied, never loaded: https only (http only for a loopback test server). */
export function publicUrl(value: unknown): string {
  try {
    if (typeof value !== 'string' || value.length > 2048) return '';
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.href.length > 2048) return '';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackAddress(url.hostname.replace(/^\[|\]$/g, '')))) return url.href;
  } catch { /* not a URL */ }
  return '';
}
const kindOf = (value: unknown): value is Kind => typeof value === 'string' && kinds.includes(value as Kind);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function targetOf(value: unknown): PublishTarget {
  if (!record(value) || !kindOf(value.kind)) throw new Error('Invalid target.');
  const keys = value.kind === 'cloudflare' ? ['kind', 'account', 'project'] : value.kind === 'netlify' ? ['kind', 'site'] : value.kind === 'vercel' ? ['kind', 'project', 'team'] : ['kind', 'endpoint', 'region', 'bucket', 'prefix', 'publicBase'];
  if (Object.keys(value).some(k => !keys.includes(k)) || Object.values(value).some(v => typeof v !== 'string')) throw new Error('Invalid target.');
  const target = value as unknown as PublishTarget;
  const adapter = createTarget(target, () => null); adapter.close();
  return target;
}
export interface DeploymentSummary { kind: Kind; ref: string; target: PublishTarget; url: string; status: LogEntry['status']; publishedAt: number; fileCount: number; removable: boolean }
type Pending = { target: PublishTarget; hash: string; noindex: boolean; baseline: string; tokenRevision: number };
const fingerprint = (preview: PublishPreview) => [preview.files, preview.strippedLinks, preview.blocked, preview.errors, preview.sourceHashes];
function deploymentUrl(result: Deployment, kind: Kind, files: PublishPreview['files']): string {
  const url = publicUrl(result.url);
  if (!url || kind === 's3' || files.some(f => f.path === 'index.html')) return url;
  const page = files.find(f => /\.html$/i.test(f.path));
  return page ? publicUrl(new URL(page.path.split('/').map(encodeURIComponent).join('/'), `${url.replace(/\/$/, '')}/`).href) : url;
}

export class PublishService {
  private pending = new Map<string, Pending>();
  private busy = new Set<string>();
  private tokens: PublishTokenStore;
  private tokenRevision = 0;
  constructor(private userData: string, codec: SecretCodec, private adapter: (target: PublishTarget, token: () => string | null) => TargetAdapter = createTarget) { this.tokens = new PublishTokenStore(userData, codec); }
  private file(name: string) { return path.join(this.userData, 'publish', name); }
  private targets(): Partial<Record<Kind, PublishTarget>> {
    const saved = readPrivate(this.file('targets.json'));
    if (saved === null) return {};
    if (!record(saved) || Object.keys(saved).some(k => !kindOf(k))) throw new Error('Invalid target store.');
    const result: Partial<Record<Kind, PublishTarget>> = {};
    for (const [kind, value] of Object.entries(saved)) { const target = targetOf(value); if (target.kind !== kind) throw new Error('Invalid target store.'); result[kind as Kind] = target; }
    return result;
  }
  private logFile(workspace: string, kind: Kind) { return this.file(`log-${digest([workspace, kind])}.json`); }
  private log(workspace: string, kind: Kind): LogEntry[] {
    return readLog(this.logFile(workspace, kind), value => { const target = targetOf(value); if (target.kind !== kind) throw new Error('Invalid publish log.'); return target; });
  }
  /** Every logged deployment of a workspace, newest first. A damaged log is named, not hidden or reset. */
  deployments(workspace: string): { deployments: DeploymentSummary[]; damaged: Kind[] } {
    const deployments: DeploymentSummary[] = [], damaged: Kind[] = [];
    for (const kind of kinds) {
      try { for (const e of this.log(workspace, kind)) deployments.push({ kind, ref: e.ref, target: e.target, url: publicUrl(e.deployment.url), status: e.status, publishedAt: e.publishedAt, fileCount: e.fileCount, removable: !!e.deployment.id }); }
      catch { damaged.push(kind); }
    }
    return { deployments: deployments.sort((a, b) => b.publishedAt - a.publishedAt), damaged };
  }
  list() { return Object.values(this.targets()); }
  private idle() { if (this.busy.size) throw new Error('Publish is already running.'); }
  save(value: unknown) { this.idle(); const target = targetOf(value); const targets = this.targets(); targets[target.kind] = target; writePrivate(this.file('targets.json'), targets); }
  remove(kind: unknown) { this.idle(); if (!kindOf(kind)) throw new Error('Invalid target.'); const targets = this.targets(); delete targets[kind]; writePrivate(this.file('targets.json'), targets); }
  saveToken(kind: unknown, token: unknown) { this.idle(); if (!kindOf(kind) || typeof token !== 'string') throw new Error('Invalid token.'); this.tokens.save(kind, token); this.tokenRevision++; }
  clearToken(kind: unknown) { this.idle(); if (!kindOf(kind)) throw new Error('Invalid target.'); this.tokens.clear(kind); this.tokenRevision++; }
  private target(kind: unknown) { if (!kindOf(kind)) throw new Error('Invalid target.'); const target = this.targets()[kind]; if (!target) throw new Error('Target is not configured.'); return target; }
  private connect(target: PublishTarget) { return this.adapter(target, () => this.tokens.get(target.kind)); }
  async test(kind: unknown) { const adapter = this.connect(this.target(kind)); try { await adapter.testConnection(); } finally { adapter.close(); } }
  preview(workspace: string, kind: unknown, noindex: unknown) {
    this.idle();
    if (typeof noindex !== 'boolean') throw new Error('Invalid preview options.');
    const target = this.target(kind), previous = this.log(workspace, target.kind);
    const preview = stageNotes(workspace, undefined, { noindex });
    fs.rmSync(preview.directory, { recursive: true, force: true });
    const key = digest([workspace, target.kind]);
    const baseline = digest(previous), hash = digest([workspace, target, noindex, this.tokenRevision, fingerprint(preview), baseline]);
    this.pending.set(key, { target, hash, noindex, baseline, tokenRevision: this.tokenRevision });
    // The diff is against the last publish that completed to this same target, not a failed attempt.
    const last = [...previous].reverse().find(e => e.status === 'complete' && e.files && sameTarget(e.target, target));
    const before = new Map((last?.files ?? []).map(f => [f.path, f.sha256]));
    const after = new Map(preview.files.map(f => [f.path, f.sha256]));
    return { hash, files: preview.files, strippedLinks: preview.strippedLinks, blocked: preview.blocked, errors: preview.errors,
      added: preview.files.filter(f => !before.has(f.path)).map(f => f.path), changed: preview.files.filter(f => before.has(f.path) && before.get(f.path) !== f.sha256).map(f => f.path), removed: [...before.keys()].filter(p => !after.has(p)) };
  }
  private async locked<T>(workspace: string, kind: Kind, action: () => Promise<T>): Promise<T> {
    const key = digest([workspace, kind]); if (this.busy.size) throw new Error('Publish is already running.');
    this.busy.add(key); try { return await action(); } finally { this.busy.delete(key); }
  }
  async publish(workspace: string, kind: unknown, hash: unknown) {
    if (!kindOf(kind) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid confirmation.');
    return this.locked(workspace, kind, async () => {
      const key = digest([workspace, kind]), pending = this.pending.get(key);
      const file = this.logFile(workspace, kind), entries = this.log(workspace, kind);
      if (!pending || pending.hash !== hash || pending.tokenRevision !== this.tokenRevision || !sameTarget(this.target(kind), pending.target) || digest(entries) !== pending.baseline) throw new Error('The preview changed.');
      this.pending.delete(key);
      const fresh = stageNotes(workspace, undefined, { noindex: pending.noindex });
      try {
        if (digest([workspace, pending.target, pending.noindex, this.tokenRevision, fingerprint(fresh), pending.baseline]) !== hash) throw new Error('The preview changed.');
        if (fresh.errors.length || !fresh.files.length) throw new Error('The preview cannot be published.');
        if (Buffer.byteLength(JSON.stringify(entries)) + logGrowth(fresh.files) > LOG_BUDGET) throw new Error('The publish log is full. Unpublish older deployments first.');
        const entry: LogEntry = { ref: randomBytes(16).toString('hex'), target: pending.target, deployment: { id: '', url: '', keys: [] }, status: 'partial', publishedAt: Date.now(), fileCount: 0 };
        // Before connecting, check the log is writable. Keep an empty record after a crash so
        // a publish whose provider never returned an ID has a visible local history.
        entries.push(entry);
        writeLog(file, entries);
        const adapter = this.connect(pending.target);
        const save = (deployment: Deployment, complete: boolean) => {
          const url = deploymentUrl(deployment, kind, fresh.files);
          entry.deployment = { ...deployment, url };
          entry.fileCount = complete ? fresh.files.length : deployment.keys.length;
          if (complete && url) { entry.status = 'complete'; entry.files = fresh.files; }
          writeLog(file, entries);
        };
        try {
          save(await adapter.publish(fresh, deployment => save(deployment, false)), true);
          if (!entry.deployment.url) throw new Error('Invalid publish response.');
          return { ref: entry.ref, url: entry.deployment.url };
        } finally { adapter.close(); }
      } finally { fs.rmSync(fresh.directory, { recursive: true, force: true }); }
    });
  }
  /** Removes exactly one logged deployment, planned from the log alone, then its entry. */
  async unpublish(workspace: string, kind: unknown, ref: unknown) {
    if (!kindOf(kind) || typeof ref !== 'string' || !REF.test(ref)) throw new Error('Invalid deployment.');
    return this.locked(workspace, kind, async () => {
      const file = this.logFile(workspace, kind), entries = this.log(workspace, kind);
      const entry = entries.find(e => e.ref === ref); if (!entry) throw new Error('No such deployment.');
      const rest = entries.filter(e => e !== entry);
      let deployment = entry.deployment;
      // Old S3 records could share keys because they wrote to the prefix directly.
      if (deployment.legacyPrefix) {
        const kept = new Set(rest.filter(e => sameTarget(e.target, entry.target)).flatMap(e => e.deployment.keys));
        deployment = { ...deployment, keys: deployment.keys.filter(k => !kept.has(k)) };
      }
      if (deployment.id) { const adapter = this.connect(entry.target); try { await adapter.unpublish(deployment); } finally { adapter.close(); } }
      writeLog(file, rest);
    });
  }
}

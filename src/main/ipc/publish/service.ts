import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { stageNotes, type PublishPreview } from '../publish-stage';
import { createTarget, type Deployment, type PublishTarget, type TargetAdapter } from './targets';
import { PublishTokenStore, s3Location } from './tokens';
import { LOG_BUDGET, REF, logGrowth, readLog, writeLog, type LogEntry } from './log';
import { PublishHistory, digest, kinds, type Kind } from './history';
import { readPrivate, writePrivate } from '../../sync/state-store';
import { isLoopbackAddress } from '../../sync/sync-network';
import type { SecretCodec } from '../../secret-storage';

const sameTarget = (a: PublishTarget, b: PublishTarget) => digest(a) === digest(b);
const tracked = (kind: Kind) => kind === 'cloudflare' || kind === 'vercel';
const unresolved = (entry: LogEntry) => tracked(entry.target.kind) && !entry.deployment.id
  && (!!entry.deployment.attempt || !entry.tracksAttempt);
export class MatchingS3CredentialsRequired extends Error {
  constructor() { super('Enter matching S3 credentials for this endpoint and bucket.'); }
}
export class UnresolvedPublish extends Error {}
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
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function targetOf(value: unknown): PublishTarget {
  if (!record(value) || !kindOf(value.kind)) throw new Error('Invalid target.');
  const keys = value.kind === 'cloudflare' ? ['kind', 'account', 'project'] : value.kind === 'netlify' ? ['kind', 'site'] : value.kind === 'vercel' ? ['kind', 'project', 'team'] : ['kind', 'endpoint', 'region', 'bucket', 'prefix', 'publicBase'];
  if (Object.keys(value).some(k => !keys.includes(k)) || Object.values(value).some(v => typeof v !== 'string')) throw new Error('Invalid target.');
  const target = value as unknown as PublishTarget;
  const adapter = createTarget(target, () => null); adapter.close();
  return target;
}
export interface DeploymentSummary { kind: Kind; ref: string; target: PublishTarget; url: string; status: LogEntry['status']; publishedAt: number; fileCount: number; removable: boolean; unresolved?: boolean }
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
  private busy = false;
  private tokens: PublishTokenStore;
  private history: PublishHistory;
  private tokenRevision = 0;
  constructor(private userData: string, codec: SecretCodec, private adapter: (target: PublishTarget, token: () => string | null) => TargetAdapter = createTarget) {
    this.tokens = new PublishTokenStore(userData, codec);
    this.history = new PublishHistory(this.file(''));
  }
  private file(name: string) { return path.join(this.userData, 'publish', name); }
  private targets(): Partial<Record<Kind, PublishTarget>> {
    const saved = readPrivate(this.file('targets.json'));
    if (saved === null) return {};
    if (!record(saved) || Object.keys(saved).some(k => !kindOf(k))) throw new Error('Invalid target store.');
    const result: Partial<Record<Kind, PublishTarget>> = {};
    for (const [kind, value] of Object.entries(saved)) { const target = targetOf(value); if (target.kind !== kind) throw new Error('Invalid target store.'); result[kind as Kind] = target; }
    return result;
  }
  private log(file: string, kind?: Kind): LogEntry[] {
    const entries = readLog(file, targetOf);
    const expected = kind ?? entries[0]?.target.kind;
    if (entries.some(entry => entry.target.kind !== expected)) throw new Error('Invalid publish log.');
    return entries;
  }
  deployments(workspace: string | null): { deployments: DeploymentSummary[]; damaged: Kind[]; damagedHistory?: true } {
    const deployments: DeploymentSummary[] = [], damaged: Kind[] = [];
    let damagedHistory = false;
    const add = (e: LogEntry) => deployments.push({
      kind: e.target.kind, ref: e.ref, target: e.target, url: publicUrl(e.deployment.url), status: e.status,
      publishedAt: e.publishedAt, fileCount: e.fileCount, removable: !!e.deployment.id || !!e.deployment.attempt,
      ...(unresolved(e) ? { unresolved: true } : {}),
    });
    if (workspace === null) {
      for (const file of this.history.allFiles()) {
        try { this.log(file).forEach(add); } catch { damagedHistory = true; }
      }
    } else {
      const scope = this.history.workspace(workspace);
      for (const kind of kinds) {
        try { scope.files(kind).flatMap(file => this.log(file, kind)).forEach(add); }
        catch { damaged.push(kind); }
      }
    }
    return { deployments: deployments.sort((a, b) => b.publishedAt - a.publishedAt), damaged, ...(damagedHistory ? { damagedHistory: true } : {}) };
  }
  list() { return Object.values(this.targets()); }
  private idle() { if (this.busy) throw new Error('Publish is already running.'); }
  save(value: unknown) { this.idle(); const target = targetOf(value); const targets = this.targets(); targets[target.kind] = target; writePrivate(this.file('targets.json'), targets); }
  remove(kind: unknown) { this.idle(); if (!kindOf(kind)) throw new Error('Invalid target.'); const targets = this.targets(); delete targets[kind]; writePrivate(this.file('targets.json'), targets); }
  saveToken(kind: unknown, token: unknown, expected?: unknown) {
    this.idle();
    if (!kindOf(kind) || typeof token !== 'string') throw new Error('Invalid token.');
    const scope = this.tokenScope(kind);
    if (typeof scope === 'object') {
      const target = targetOf(expected);
      if (target.kind !== 's3' || s3Location(target) !== s3Location(scope)) throw new Error('The S3 target changed.');
    }
    this.tokens.save(scope, token);
    this.tokenRevision++;
  }
  clearToken(kind: unknown) {
    this.idle();
    if (!kindOf(kind)) throw new Error('Invalid target.');
    this.tokens.clear(this.tokenScope(kind));
    this.tokenRevision++;
  }
  private target(kind: unknown) { if (!kindOf(kind)) throw new Error('Invalid target.'); const target = this.targets()[kind]; if (!target) throw new Error('Target is not configured.'); return target; }
  private tokenScope(kind: Kind) {
    if (kind !== 's3') return kind;
    const target = this.target(kind);
    if (target.kind !== 's3') throw new Error('Invalid S3 target.');
    return target;
  }
  private connect(target: PublishTarget) {
    if (target.kind !== 's3') return this.adapter(target, () => this.tokens.get(target.kind));
    const key = this.tokens.get(target);
    if (!key) throw new MatchingS3CredentialsRequired();
    return this.adapter(target, () => key);
  }
  async test(kind: unknown) { const adapter = this.connect(this.target(kind)); try { await adapter.testConnection(); } finally { adapter.close(); } }
  private checkResolved(entries: LogEntry[]) {
    if (entries.some(unresolved)) throw new UnresolvedPublish('The previous deployment attempt is unresolved. Check Deployments before publishing again.');
  }
  preview(workspace: string, kind: unknown, noindex: unknown) {
    this.idle();
    if (typeof noindex !== 'boolean') throw new Error('Invalid preview options.');
    const target = this.target(kind), scope = this.history.workspace(workspace);
    const previous = scope.files(target.kind).flatMap(file => this.log(file, target.kind)).sort((a, b) => a.publishedAt - b.publishedAt);
    this.checkResolved(previous);
    const preview = stageNotes(scope.root, undefined, { noindex });
    fs.rmSync(preview.directory, { recursive: true, force: true });
    const key = digest([scope.key, target.kind]);
    const baseline = digest(previous), hash = digest([scope.key, target, noindex, this.tokenRevision, fingerprint(preview), baseline]);
    this.pending.set(key, { target, hash, noindex, baseline, tokenRevision: this.tokenRevision });
    // The diff is against the last publish that completed to this same target, not a failed attempt.
    const last = [...previous].reverse().find(e => e.status === 'complete' && e.files && sameTarget(e.target, target));
    const before = new Map((last?.files ?? []).map(f => [f.path, f.sha256]));
    const after = new Map(preview.files.map(f => [f.path, f.sha256]));
    return { hash, files: preview.files, strippedLinks: preview.strippedLinks, blocked: preview.blocked, errors: preview.errors,
      added: preview.files.filter(f => !before.has(f.path)).map(f => f.path), changed: preview.files.filter(f => before.has(f.path) && before.get(f.path) !== f.sha256).map(f => f.path), removed: [...before.keys()].filter(p => !after.has(p)) };
  }
  private async locked<T>(action: () => Promise<T>): Promise<T> {
    this.idle();
    this.busy = true;
    try { return await action(); } finally { this.busy = false; }
  }
  async publish(workspace: string, kind: unknown, hash: unknown) {
    if (!kindOf(kind) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid confirmation.');
    return this.locked(async () => {
      const scope = this.history.workspace(workspace);
      const key = digest([scope.key, kind]), pending = this.pending.get(key);
      const file = scope.primary(kind), entries = this.log(file, kind);
      const previous = [...entries, ...scope.files(kind).slice(1).flatMap(file => this.log(file, kind))].sort((a, b) => a.publishedAt - b.publishedAt);
      this.checkResolved(previous);
      if (!pending || pending.hash !== hash || pending.tokenRevision !== this.tokenRevision || !sameTarget(this.target(kind), pending.target) || digest(previous) !== pending.baseline) throw new Error('The preview changed.');
      this.pending.delete(key);
      const fresh = stageNotes(scope.root, undefined, { noindex: pending.noindex });
      try {
        if (digest([scope.key, pending.target, pending.noindex, this.tokenRevision, fingerprint(fresh), pending.baseline]) !== hash) throw new Error('The preview changed.');
        if (fresh.errors.length || !fresh.files.length) throw new Error('The preview cannot be published.');
        if (Buffer.byteLength(JSON.stringify(entries)) + logGrowth(fresh.files) > LOG_BUDGET) throw new Error('The publish log is full. Unpublish older deployments first.');
        const entry: LogEntry = { ref: randomBytes(16).toString('hex'), target: pending.target, deployment: { id: '', url: '', keys: [] }, status: 'partial', publishedAt: Date.now(), fileCount: 0,
          ...(tracked(kind) ? { tracksAttempt: true } : {}) };
        const adapter = this.connect(pending.target);
        const save = (deployment: Deployment, complete: boolean) => {
          const url = deploymentUrl(deployment, kind, fresh.files);
          entry.deployment = { ...deployment, url };
          entry.fileCount = complete ? fresh.files.length : deployment.keys.length;
          if (complete && url) { entry.status = 'complete'; entry.files = fresh.files; }
          writeLog(file, entries);
        };
        try {
          entries.push(entry);
          writeLog(file, entries);
          save(await adapter.publish(fresh, deployment => save(deployment, false), entry.ref), true);
          if (!entry.deployment.url) throw new Error('Invalid publish response.');
          return { ref: entry.ref, url: entry.deployment.url };
        } finally { adapter.close(); }
      } finally { fs.rmSync(fresh.directory, { recursive: true, force: true }); }
    });
  }
  /** Removes exactly one logged deployment, planned from the log alone, then its entry. */
  async unpublish(workspace: string | null, kind: unknown, ref: unknown, credential?: string) {
    if (!kindOf(kind) || typeof ref !== 'string' || !REF.test(ref)) throw new Error('Invalid deployment.');
    return this.locked(async () => {
      const files = workspace === null ? this.history.allFiles() : this.history.workspace(workspace).files(kind);
      const matches = [];
      for (const file of files) {
        let entries: LogEntry[];
        try { entries = this.log(file, workspace === null ? undefined : kind); }
        catch (error) { if (workspace !== null) throw error; continue; }
        const entry = entries.find(e => e.ref === ref && e.target.kind === kind);
        if (entry) matches.push({ file, entries, entry });
      }
      if (!matches.length) throw new Error('No such deployment.');
      if (matches.length > 1) throw new Error('The deployment reference is ambiguous.');
      const { file, entries, entry } = matches[0];
      let deployment = entry.deployment;
      if (entry.target.kind === 's3' && deployment.legacyPrefix) {
        const location = s3Location(entry.target), kept = new Set<string>();
        for (const otherFile of this.history.allFiles()) {
          for (const other of otherFile === file ? entries : this.log(otherFile)) {
            if (other === entry || other.target.kind !== 's3' || s3Location(other.target) !== location) continue;
            for (const key of other.deployment.keys) kept.add(key);
            if (other.deployment.pendingKey) kept.add(other.deployment.pendingKey);
          }
        }
        const { pendingKey, ...logged } = deployment;
        deployment = { ...logged, keys: deployment.keys.filter(key => !kept.has(key)),
          ...(pendingKey && !kept.has(pendingKey) ? { pendingKey } : {}) };
      }
      if (credential !== undefined) {
        if (entry.target.kind !== 's3' || !deployment.id) throw new Error('Invalid credential request.');
        this.tokens.save(entry.target, credential);
        this.tokenRevision++;
      }
      if (unresolved(entry) && !deployment.attempt) {
        throw new UnresolvedPublish('This older deployment has no recovery identifier. Check the provider for the deployment.');
      }
      if (deployment.id || deployment.attempt) {
        const adapter = this.connect(entry.target);
        try {
          if (deployment.attempt) {
            const id = await adapter.findDeployment?.(deployment.attempt);
            if (!id) throw new UnresolvedPublish('Could not find the deployment at the provider yet. The record is still unresolved.');
            const { attempt, ...known } = deployment;
            deployment = entry.deployment = { ...known, id };
            writeLog(file, entries);
          }
          await adapter.unpublish(deployment);
        } finally { adapter.close(); }
      }
      writeLog(file, entries.filter(e => e !== entry));
    });
  }
}

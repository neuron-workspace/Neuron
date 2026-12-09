import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { stageNotes, type PublishPreview } from '../publish-stage';
import { createTarget, type Deployment, type PublishTarget, type TargetAdapter } from './targets';
import { PublishTokenStore } from './tokens';
import { readPrivate, writePrivate } from '../../sync/state-store';
import type { SecretCodec } from '../../secret-storage';

const kinds = ['cloudflare', 'netlify', 'vercel', 's3'] as const;
type Kind = typeof kinds[number];
const kindOf = (value: unknown): value is Kind => typeof value === 'string' && kinds.includes(value as Kind);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function targetOf(value: unknown): PublishTarget {
  if (!record(value) || !kindOf(value.kind)) throw new Error('Invalid target.');
  const keys = value.kind === 'cloudflare' ? ['kind', 'account', 'project'] : value.kind === 'netlify' ? ['kind', 'site'] : value.kind === 'vercel' ? ['kind', 'project', 'team'] : ['kind', 'endpoint', 'region', 'bucket', 'prefix'];
  if (Object.keys(value).some(k => !keys.includes(k)) || Object.values(value).some(v => typeof v !== 'string')) throw new Error('Invalid target.');
  const target = value as unknown as PublishTarget;
  const adapter = createTarget(target, () => null); adapter.close();
  return target;
}
type Entry = { target: PublishTarget; deployment: Deployment; files: PublishPreview['files'] };
type Log = { entries: Entry[] };
type Pending = { workspace: string; target: PublishTarget; preview: PublishPreview; hash: string; noindex: boolean; baseline: string; tokenRevision: number };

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
  private log(workspace: string, kind: Kind): Log | null {
    const value = readPrivate(this.logFile(workspace, kind), 16 * 1024 * 1024);
    if (value === null) return null;
    const entries = record(value) && Array.isArray(value.entries) ? value.entries : [value];
    if (!entries.length) throw new Error('Invalid publish log.');
    return { entries: entries.map((entry: unknown) => {
      if (!record(entry) || !record(entry.deployment) || typeof entry.deployment.id !== 'string' || !Array.isArray(entry.files)) throw new Error('Invalid publish log.');
      const target = targetOf(entry.target); if (target.kind !== kind) throw new Error('Invalid publish log.');
      const deployment = entry.deployment;
      if (deployment.url !== undefined && typeof deployment.url !== 'string' || deployment.keys !== undefined && (!Array.isArray(deployment.keys) || deployment.keys.some(k => typeof k !== 'string'))) throw new Error('Invalid publish log.');
      return { target, deployment: { id: deployment.id as string, url: (deployment.url as string | undefined) ?? '', keys: (deployment.keys as string[] | undefined) ?? [] }, files: entry.files as PublishPreview['files'] };
    }) };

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
    const key = digest([workspace, target.kind]);
    const old = this.pending.get(key); if (old) fs.rmSync(old.preview.directory, { recursive: true, force: true });
    const baseline = digest(previous), hash = digest([workspace, target, noindex, this.tokenRevision, preview.files, preview.strippedLinks, preview.blocked, preview.errors, preview.sourceHashes, baseline]);
    this.pending.set(key, { workspace, target, preview, hash, noindex, baseline, tokenRevision: this.tokenRevision });
    const before = new Map((previous?.entries.at(-1)?.files ?? []).map(f => [f.path, f.sha256]));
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
      if (!pending || pending.hash !== hash || pending.tokenRevision !== this.tokenRevision || digest(this.target(kind)) !== digest(pending.target) || digest(this.log(workspace, kind)) !== pending.baseline) throw new Error('The preview changed.');
      const fresh = stageNotes(workspace, undefined, { noindex: pending.noindex });
      try { if (digest([fresh.files, fresh.strippedLinks, fresh.blocked, fresh.errors, fresh.sourceHashes]) !== digest([pending.preview.files, pending.preview.strippedLinks, pending.preview.blocked, pending.preview.errors, pending.preview.sourceHashes])) throw new Error('The preview changed.'); }
      finally { fs.rmSync(fresh.directory, { recursive: true, force: true }); }
      if (pending.preview.errors.length || !pending.preview.files.length) throw new Error('The preview cannot be published.');
      if (Buffer.byteLength(JSON.stringify(pending.preview.files)) > 6 * 1024 * 1024) throw new Error('The publish log would be too large.');
      this.pending.delete(key);
      const adapter = this.connect(pending.target);
      const entries = this.log(workspace, kind)?.entries ?? [];
      let index = -1;
      const progress = (deployment: Deployment) => {
        const entry = { target: pending.target, deployment, files: pending.preview.files };
        if (index < 0) { index = entries.length; entries.push(entry); } else entries[index] = entry;
        writePrivate(this.logFile(workspace, kind), { entries });
      };
      try { const deployment = await adapter.publish(pending.preview, progress); progress(deployment); return deployment; }
      finally { adapter.close(); fs.rmSync(pending.preview.directory, { recursive: true, force: true }); }
    });
  }
  async unpublish(workspace: string, kind: unknown) {
    if (!kindOf(kind)) throw new Error('Invalid target.');
    return this.locked(workspace, kind, async () => {
      const log = this.log(workspace, kind); if (!log) throw new Error('No publish log.');
      while (log.entries.length) {
        const entry = log.entries[log.entries.length - 1];
        const adapter = this.connect(entry.target);
        try { await adapter.unpublish(entry.deployment); } finally { adapter.close(); }
        log.entries.pop();
        if (log.entries.length) writePrivate(this.logFile(workspace, kind), log);
        else fs.unlinkSync(this.logFile(workspace, kind));
      }
    });
  }
}

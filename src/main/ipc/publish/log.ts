import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readPrivate, writePrivate } from '../../sync/state-store';
import type { StagedFile } from '../publish-stage';
import type { Deployment, PublishTarget } from './targets';

/**
 * The durable record of what each publish sent, one file per workspace and provider in userData.
 * Unpublish builds its plan from this alone. Written atomically (temp file, then rename) and never
 * reset when damaged: a log that cannot be read stops publishing for that target instead of
 * forgetting what is public.
 */
export interface LogEntry {
  /** Neuron's own ID for the entry, also used to reconcile a lost create response. */
  ref: string;
  target: PublishTarget;
  deployment: Deployment;
  /** 'partial': the upload failed midway or the provider's answer was unusable; what was sent is in deployment. */
  status: 'partial' | 'complete';
  publishedAt: number;
  fileCount: number;
  /** New records distinguish pre-create failures from a lost create response. */
  tracksAttempt?: true;
  /** The exact site manifest, used as the diff baseline while this deployment exists. */
  files?: StagedFile[];
}

/** readPrivate refuses anything larger; publishing refuses to grow a log past LOG_BUDGET. */
export const LOG_LIMIT = 16 * 1024 * 1024;
export const LOG_BUDGET = 15 * 1024 * 1024;
export const REF = /^[a-f0-9]{32}$/;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const invalid = () => new Error('Invalid publish log.');

function fileOf(value: unknown): StagedFile {
  if (!record(value) || !text(value.path, 32768) || !value.path || !count(value.size) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) throw invalid();
  return { path: value.path, size: value.size, sha256: value.sha256 };
}

function entryOf(value: unknown, targetOf: (value: unknown) => PublishTarget): LogEntry {
  if (!record(value) || typeof value.ref !== 'string' || !REF.test(value.ref) || (value.status !== 'partial' && value.status !== 'complete')
    || !count(value.publishedAt) || value.publishedAt > 8.64e15 || !count(value.fileCount) || !record(value.deployment)) throw invalid();
  const { id, url, keys, pendingKey, legacyPrefix, attempt } = value.deployment;
  if (!text(id, 200) || (id && !/^[a-zA-Z0-9_-]+$/.test(id)) || !text(url, 2048) || !Array.isArray(keys) || keys.length > 20000
    || keys.some(key => !text(key, 32768) || !key) || new Set(keys).size !== keys.length
    || (pendingKey !== undefined && (!text(pendingKey, 32768) || !pendingKey || keys.includes(pendingKey)))
    || (legacyPrefix !== undefined && legacyPrefix !== true)
    || (attempt !== undefined && (attempt !== value.ref || id || value.status !== 'partial'))
    || (value.tracksAttempt !== undefined && value.tracksAttempt !== true)) throw invalid();
  if (value.files !== undefined && (!Array.isArray(value.files) || value.files.length > 20000)) throw invalid();
  const target = targetOf(value.target);
  if ((pendingKey || legacyPrefix) && target.kind !== 's3') throw invalid();
  if ((attempt || value.tracksAttempt) && target.kind !== 'cloudflare' && target.kind !== 'vercel') throw invalid();
  const deployment = { id, url, keys: keys as string[], ...(pendingKey ? { pendingKey } : {}), ...(legacyPrefix ? { legacyPrefix } : {}),
    ...(typeof attempt === 'string' ? { attempt } : {}) };
  const entry: LogEntry = { ref: value.ref, target, deployment, status: value.status, publishedAt: value.publishedAt, fileCount: value.fileCount };
  if (value.tracksAttempt) entry.tracksAttempt = true;
  if (value.files) entry.files = value.files.map(fileOf);
  return entry;
}

/** Every entry, oldest first; [] when nothing was ever logged. Throws on damage. */
export function readLog(file: string, targetOf: (value: unknown) => PublishTarget): LogEntry[] {
  const value = readPrivate(file, LOG_LIMIT);
  if (value === null && !fs.existsSync(file)) return [];
  if (!record(value) || (value.version !== undefined && value.version !== 1) || !Array.isArray(value.entries) || !value.entries.length) throw invalid();
  const entries = value.entries.map((entry, index) => {
    if (value.version === 1) return entryOf(entry, targetOf);
    // The initial publish implementation wrote unversioned logs with no local ID or status.
    if (!record(entry) || !record(entry.deployment) || !Array.isArray(entry.files)) throw invalid();
    const { target, files, deployment } = entry;
    const ref = createHash('sha256').update(JSON.stringify([path.basename(file), index, entry])).digest('hex').slice(0, 32);
    return entryOf({ ref, target, files, status: deployment.url ? 'complete' : 'partial', publishedAt: 0, fileCount: files.length,
      deployment: { id: deployment.id, url: deployment.url ?? '', keys: deployment.keys ?? [], legacyPrefix: targetOf(target).kind === 's3' || undefined } }, targetOf);
  });
  if (new Set(entries.map(entry => entry.ref)).size !== entries.length) throw invalid();
  return entries;
}

/** Replaces the log atomically; with no entries left the file is removed. */
export function writeLog(file: string, entries: LogEntry[]): void {
  if (entries.length) writePrivate(file, { version: 1, entries });
  else fs.rmSync(file, { force: true });
  if (process.platform !== 'win32') {
    const fd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

/** An upper bound on the bytes a publish of these files adds, checked before anything is sent. */
export function logGrowth(files: StagedFile[]): number {
  return 2 * Buffer.byteLength(JSON.stringify(files)) + files.length * 300 + 8192;
}

// Main's side of an S3 store (S2b): checking the location the Settings window
// sends, and keeping its access key. The key lives in <userData>/sync/credentials.json,
// wrapped by the OS keychain exactly as keys.json is; no keychain, no key. It is
// written from a write-only IPC and read back only to hand to the sync process in
// memory: never to a page, a log or settings.json. Once a workspace syncs, its
// entry is bound to that endpoint and bucket, so a changed location never receives it.
// No electron import and no SDK here (D40): main passes in the codec.
import { scryptSync } from 'node:crypto';
import * as path from 'node:path';
import { decodeSecret, encodeSecret, noKeychainError, type EncryptedSecret, type SecretCodec } from '../secret-storage';
import { readPrivate, writePrivate } from './state-store';
import { parseEndpoint, validatePinnedCertificate } from './sync-network';
import { SyncError, type S3Credentials, type S3StoreConfig } from './types';

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX = /^(?:[A-Za-z0-9._-]+\/)*$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const PIN = /^[A-Za-z0-9+/]{43}=$/;
const KEY = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/\s/.test(v);

/**
 * The S3 location from the Settings window, checked. A blank endpoint means AWS,
 * derived from the region the person typed: no endpoint, region or bucket is ever
 * filled in for them. Unknown members are refused, not dropped.
 */
export function parseS3Target(raw: unknown, saved = false): S3StoreConfig {
  const bad = (message: string) => new SyncError('workspace', message);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Not an S3 store configuration.');
  const t = raw as Record<string, unknown>;
  const keys = ['kind', 'endpoint', 'region', 'bucket', 'prefix', 'spkiPin'];
  if (saved) keys.push('certificatePem');
  if (Object.keys(t).some((k) => !keys.includes(k)) || t.kind !== 's3') throw bad('Not an S3 store configuration.');
  for (const k of ['endpoint', 'region', 'bucket', 'prefix', 'spkiPin']) if (t[k] !== undefined && typeof t[k] !== 'string') throw bad('Not an S3 store configuration.');
  const text = (k: string) => ((t[k] as string | undefined) ?? '').trim();
  const region = text('region'), bucket = text('bucket'), endpointText = text('endpoint'), spkiPin = text('spkiPin');
  let prefix = text('prefix');
  if (!REGION.test(region)) throw bad('Enter the S3 region (for example us-east-1, or auto for Cloudflare R2).');
  if (!BUCKET.test(bucket)) throw bad('Enter a valid S3 bucket name.');
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  if (prefix && (!PREFIX.test(prefix) || prefix.length > 256 || prefix.split('/').some((p) => p === '.' || p === '..'))) throw bad('The S3 key prefix must be folder names ending in "/".');
  if (spkiPin && !PIN.test(spkiPin)) throw bad('The certificate pin must be a base64 SHA-256 hash.');
  const endpoint = endpointText ? parseEndpoint(endpointText).origin : `https://s3.${region}.amazonaws.com`;
  if (spkiPin && !endpoint.startsWith('https:')) throw bad('A certificate pin needs an HTTPS URL.');
  if (!spkiPin && t.certificatePem !== undefined) throw bad('A confirmed certificate pin is required.');
  const certificatePem = saved && spkiPin ? validatePinnedCertificate(t.certificatePem, spkiPin) : undefined;
  return { kind: 's3', endpoint, region, bucket, ...(prefix ? { prefix } : {}), ...(spkiPin ? { spkiPin } : {}), ...(certificatePem ? { certificatePem } : {}) };
}

/** A short, secret-free description for the Settings list. */
export function describeS3(config: S3StoreConfig): string {
  return `s3://${config.bucket}/${config.prefix ?? ''} · ${new URL(config.endpoint).host}`;
}

/** The access key id and secret, checked. Nothing else is accepted (no session token from a page). */
export function parseS3Credentials(raw: unknown): S3Credentials | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (Object.keys(c).some((k) => k !== 'accessKeyId' && k !== 'secretAccessKey')) return null;
  return KEY(c.accessKeyId) && KEY(c.secretAccessKey) ? { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } : null;
}

interface Entry { accessKeyId: EncryptedSecret; secretAccessKey: EncryptedSecret; bound?: string }
/** `entries`: S3 keys. Other sections (OAuth tokens, store-setup.ts) are kept as they are. */
export type CredentialFile = { v: 1; entries: Record<string, Entry>; [section: string]: unknown };

export const credentialsFileOf = (userData: string) => path.join(userData, 'sync', 'credentials.json');
const fileOf = credentialsFileOf;
const credentialIds = new Map<string, string>();
/** Derive an entry ID so the credentials file holds no workspace paths. */
export function credentialIdOf(workspaceKey: string): string {
  let id = credentialIds.get(workspaceKey);
  if (id === undefined) {
    id = scryptSync(workspaceKey, 'neuron-sync-credentials', 16).toString('hex');
    credentialIds.set(workspaceKey, id);
  }
  return id;
}
const idOf = credentialIdOf;
const bindingOf = (config: S3StoreConfig) => JSON.stringify([config.endpoint, config.bucket, config.prefix]);

export function loadCredentialFile(userData: string): CredentialFile {
  const saved = readPrivate(fileOf(userData)) as Partial<CredentialFile> | null;
  if (!saved) return { v: 1, entries: {} };
  if (typeof saved !== 'object' || Array.isArray(saved) || saved.v !== 1 || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries)) {
    throw new SyncError('state', 'The sync credentials file is damaged');
  }
  return { ...saved, v: 1, entries: { ...saved.entries } };
}
const load = loadCredentialFile;

export class S3CredentialStore {
  constructor(private readonly userData: string, private readonly codec: SecretCodec) {}

  /** Saved for this workspace, and not yet bound to another location. Asking never decrypts. */
  has(workspaceKey: string): boolean {
    try { return Object.hasOwn(load(this.userData).entries, idOf(workspaceKey)); } catch { return false; }
  }

  save(workspaceKey: string, credentials: S3Credentials): void {
    if (!this.codec.available) throw new SyncError('state', noKeychainError(process.platform));
    const file = load(this.userData);
    file.entries[idOf(workspaceKey)] = {
      accessKeyId: encodeSecret(credentials.accessKeyId, this.codec),
      secretAccessKey: encodeSecret(credentials.secretAccessKey, this.codec),
    };
    writePrivate(fileOf(this.userData), file);
  }

  clear(workspaceKey: string): void {
    const file = load(this.userData);
    if (!Object.hasOwn(file.entries, idOf(workspaceKey))) return;
    delete file.entries[idOf(workspaceKey)];
    writePrivate(fileOf(this.userData), file);
  }

  /** Setup or join saved this store for the workspace: from now on the key goes to it only. */
  bind(workspaceKey: string, config: S3StoreConfig): void {
    const file = load(this.userData);
    const id = idOf(workspaceKey);
    if (!Object.hasOwn(file.entries, id)) return;
    file.entries[id] = { ...file.entries[id], bound: bindingOf(config) };
    writePrivate(fileOf(this.userData), file);
  }

  /**
   * The keys for this workspace's store, for the sync process only. For a workspace
   * that syncs (`bound`), only the endpoint and bucket setup saved get them: a
   * settings file pointed elsewhere gets nothing until the key is saved again.
   */
  forStore(workspaceKey: string, config: S3StoreConfig, bound: boolean): S3Credentials | null {
    const file = load(this.userData);
    const id = idOf(workspaceKey);
    const entry = Object.hasOwn(file.entries, id) ? file.entries[id] : null;
    if (!entry) return null;
    if (bound && entry.bound !== bindingOf(config)) throw new SyncError('state', 'The saved S3 access key belongs to another endpoint or bucket. Save the key again for this one.');
    const accessKeyId = decodeSecret(entry.accessKeyId, this.codec), secretAccessKey = decodeSecret(entry.secretAccessKey, this.codec);
    if (typeof entry.accessKeyId === 'string' || typeof entry.secretAccessKey === 'string' || !accessKeyId || !secretAccessKey) {
      throw new SyncError('state', 'The S3 access key could not be opened with this computer\'s keychain');
    }
    return { accessKeyId, secretAccessKey };
  }
}

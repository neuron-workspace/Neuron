// S3-compatible ObjectStore (AWS S3, Cloudflare R2, self-hosted S3) for the sync
// utility process only (D40, D41). Transport only: the object names and bytes
// are exactly the folder store's (docs/sync/format-v1.md §12), under an optional
// key prefix.
//
// Write-once is `If-None-Match: *` (412 -> 'exists'); stores that ignore it are
// refused at setup by probeS3Store(), as FAT drives are refused today. The SDK is
// given everything explicitly: static keys, region, endpoint, path-style
// addressing and checksums only when required. It never reads the default
// credential chain, ~/.aws, AWS_* variables or instance metadata.
//
// Error contract for the engine: network trouble is a plain Error (or
// SyncError 'workspace' for a refused key or missing bucket), which pauses a pass.
// Only a real oversized object is SyncError 'size'. A 404 is the only "missing".
// A listing is never returned partially.
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { parseEndpoint, pinnedAgents, withRetries, type NetworkOptions, type RetryOptions } from './sync-network';
import { checkListPrefix, checkObjectName, SyncError, validObjectName, type ObjectStore, type S3Credentials, type S3StoreConfig } from './types';

export interface S3StoreOptions extends NetworkOptions { retry?: RetryOptions; pageSize?: number }

/** A failure worth another attempt (truncated body, dropped connection). */
class Transient extends Error {}

const statusOf = (e: unknown): number | undefined => (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
const nameOf = (e: unknown): string => (e as { name?: string; Code?: string })?.Code ?? (e as { name?: string })?.name ?? '';

const RETRY_NAMES = new Set(['SlowDown', 'RequestTimeout', 'InternalError', 'ServiceUnavailable', 'ConditionalRequestConflict', 'TimeoutError', 'AbortError', 'RequestTimeoutException']);
const KEY_REFUSED = new Set(['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'ExpiredToken', 'InvalidToken', 'AllAccessDisabled']);

function retryable(e: unknown): boolean {
  if (e instanceof SyncError) return false;
  if (e instanceof Transient) return true;
  const status = statusOf(e);
  if (status === undefined) return true; // no HTTP answer: connection reset, DNS, timeout
  return status >= 500 || status === 408 || status === 409 || status === 429 || RETRY_NAMES.has(nameOf(e));
}

/** Short, secret-free description: never the URL or headers (a presigned query could carry a signature). */
function describe(e: unknown): string {
  const status = statusOf(e), name = nameOf(e) || (e as { code?: string })?.code || 'network error';
  return status ? `${name}, HTTP ${status}` : String(name);
}

function transportError(e: unknown, what: string): Error {
  if (e instanceof SyncError) return e;
  const name = nameOf(e);
  if (KEY_REFUSED.has(name) || statusOf(e) === 403) return new SyncError('workspace', `The S3 store refused this access key while ${what} (${describe(e)}). Check the key and its permissions.`);
  if (name === 'NoSuchBucket') return new SyncError('workspace', 'The S3 bucket does not exist.');
  return new Error(`The S3 store could not be reached while ${what} (${describe(e)}). Sync will try again.`);
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX = /^(?:[A-Za-z0-9._-]+\/)*$/;

function checkConfig(config: S3StoreConfig, creds: S3Credentials): void {
  // Fail closed: without explicit keys the SDK would go looking for some.
  const key = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/\s/.test(v);
  if (!creds || !key(creds.accessKeyId) || !key(creds.secretAccessKey) || (creds.sessionToken !== undefined && !key(creds.sessionToken))) {
    throw new SyncError('state', 'The S3 access key is missing. Sync never falls back to other credentials on this computer.');
  }
  if (!config || config.kind !== 's3') throw new SyncError('workspace', 'Not an S3 store configuration.');
  if (typeof config.region !== 'string' || !/^[a-z0-9-]{1,64}$/.test(config.region)) throw new SyncError('workspace', 'The S3 region is missing or invalid.');
  if (typeof config.bucket !== 'string' || !BUCKET.test(config.bucket)) throw new SyncError('workspace', 'The S3 bucket name is invalid.');
  if (config.prefix !== undefined && (typeof config.prefix !== 'string' || !PREFIX.test(config.prefix) || config.prefix.length > 256 || config.prefix.split('/').some((p) => p === '.' || p === '..'))) {
    throw new SyncError('workspace', 'The S3 key prefix must be folder names ending in "/".');
  }
}

export class S3Store implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly root: string;
  private readonly retry: RetryOptions;
  private readonly pageSize: number;

  constructor(config: S3StoreConfig, creds: S3Credentials, options: S3StoreOptions = {}) {
    checkConfig(config, creds);
    const endpoint = parseEndpoint(config.endpoint);
    const agents = pinnedAgents(endpoint, {
      ...options,
      spkiPin: options.spkiPin ?? config.spkiPin,
      certificatePem: options.certificatePem ?? config.certificatePem,
    });
    this.bucket = config.bucket;
    this.root = config.prefix ?? '';
    this.retry = options.retry ?? {};
    this.pageSize = options.pageSize ?? 1000;
    this.client = new S3Client({
      credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}) },
      region: config.region,
      endpoint: endpoint.origin,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // Retries are ours (withRetries): a retried conditional PUT needs to know it was retried.
      maxAttempts: 1,
      retryMode: 'standard',
      defaultsMode: 'standard',
      followRegionRedirects: false,
      useFipsEndpoint: false,
      useDualstackEndpoint: false,
      useAccelerateEndpoint: false,
      useArnRegion: false,
      disableS3ExpressSessionAuth: true,
      disableMultiregionAccessPoints: true,
      authSchemePreference: ['sigv4'],
      sigv4aSigningRegionSet: [config.region],
      userAgentAppId: 'neuron-sync',
      requestHandler: {
        httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent,
        connectionTimeout: agents.connectMs, requestTimeout: agents.idleMs, throwOnRequestTimeout: true,
      },
    });
  }

  private key(name: string): string { return this.root + name; }

  async putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    checkObjectName(name);
    return this.putKey(this.key(name), bytes);
  }

  /**
   * One conditional PUT, retried here. A 412 on the first attempt is 'exists'. A 412
   * after an attempt whose outcome is unknown (dropped response) may be our own
   * earlier write: then the stored bytes decide.
   */
  private async putKey(key: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    let ambiguous = false;
    try {
      return await withRetries(async (signal) => {
        try {
          await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentLength: bytes.length, IfNoneMatch: '*' }), { abortSignal: signal });
          return 'created' as const;
        } catch (e) {
          if (statusOf(e) === 412 || nameOf(e) === 'PreconditionFailed') {
            if (!ambiguous) return 'exists' as const;
            // Larger than ours means not ours: 'exists', not a size alarm.
            const there = await this.getKey(key, bytes.length).catch((g) => { if (g instanceof SyncError && g.code === 'size') return null; throw g; });
            return there && Buffer.from(there).equals(Buffer.from(bytes)) ? 'created' as const : 'exists' as const;
          }
          // Only a definite refusal (4xx other than a conflict) proves nothing was stored.
          const status = statusOf(e);
          if (status === undefined || status >= 500) ambiguous = true;
          throw e;
        }
      }, retryable, this.retry);
    } catch (e) { throw transportError(e, 'uploading'); }
  }

  async get(name: string, maxBytes: number): Promise<Uint8Array | null> {
    checkObjectName(name);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new SyncError('size', 'Invalid read limit');
    return this.getKey(this.key(name), maxBytes);
  }

  private async getKey(key: string, maxBytes: number): Promise<Uint8Array | null> {
    try {
      return await withRetries(async (signal) => {
        let out;
        try { out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal }); }
        catch (e) {
          if (nameOf(e) === 'NoSuchBucket') throw e;
          if (statusOf(e) === 404 || nameOf(e) === 'NoSuchKey') return null;
          throw e;
        }
        const body = out.Body as (AsyncIterable<Uint8Array> & { destroy?: (e?: Error) => void }) | undefined;
        const length = out.ContentLength;
        if (length !== undefined && length > maxBytes) { body?.destroy?.(); throw new SyncError('size', 'Sync object exceeds its size limit'); }
        if (!body) throw new Transient('empty response');
        const abort = () => body.destroy?.(new Transient('deadline'));
        signal.addEventListener('abort', abort, { once: true });
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for await (const chunk of body) {
            total += chunk.length;
            if (total > maxBytes) { body.destroy?.(); throw new SyncError('size', 'Sync object exceeds its size limit'); }
            chunks.push(Buffer.from(chunk));
          }
        } catch (e) {
          if (e instanceof SyncError) throw e;
          throw new Transient(`body interrupted: ${describe(e)}`);
        } finally { signal.removeEventListener('abort', abort); }
        // Never hand partial bytes to a decoder: that would read as tampering.
        if (signal.aborted) throw new Transient('deadline');
        if (length !== undefined && total !== length) throw new Transient('truncated body');
        return Buffer.concat(chunks, total); // a Buffer, as the folder store returns
      }, retryable, this.retry);
    } catch (e) { throw transportError(e, 'downloading'); }
  }

  async list(prefix: string, startAfter?: string): Promise<string[]> {
    checkListPrefix(prefix, startAfter);
    const out: string[] = [];
    let token: string | undefined;
    const seen = new Set<string>();
    try {
      for (;;) {
        const page = await withRetries((signal) => this.client.send(new ListObjectsV2Command({
          Bucket: this.bucket, Prefix: this.key(prefix), MaxKeys: this.pageSize,
          ...(startAfter !== undefined ? { StartAfter: this.key(startAfter) } : {}),
          ...(token ? { ContinuationToken: token } : {}),
        }), { abortSignal: signal }), retryable, this.retry);
        for (const item of page.Contents ?? []) {
          const key = item.Key;
          if (typeof key !== 'string' || !key.startsWith(this.root)) continue;
          const name = key.slice(this.root.length);
          // Same rule as the folder store: only protocol names, everything else is clutter.
          if (validObjectName(name) && name.startsWith(prefix) && (startAfter === undefined || name > startAfter)) out.push(name);
        }
        if (!page.IsTruncated) break;
        token = page.NextContinuationToken;
        if (!token || seen.has(token)) throw new Error('The S3 listing did not continue properly');
        seen.add(token);
      }
    } catch (e) { throw transportError(e, 'listing'); }
    return [...new Set(out)].sort();
  }

  /** Mailbox only. An append-only key (no DeleteObject) leaves the message behind, quietly. */
  async remove(name: string): Promise<void> {
    checkObjectName(name);
    if (!name.startsWith('mailbox/')) throw new SyncError('name', 'Only mailbox objects may be removed');
    await this.removeKey(this.key(name));
  }

  private async removeKey(key: string): Promise<void> {
    try {
      await withRetries(async (signal) => {
        try { await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal }); }
        catch (e) { if (!(statusOf(e) === 403 || nameOf(e) === 'AccessDenied' || statusOf(e) === 404)) throw e; }
      }, retryable, this.retry);
    } catch (e) { throw transportError(e, 'removing a pairing message'); }
  }

  /**
   * Setup check: a second conditional write of one name must be refused. Uses a key
   * outside the protocol grammar, which listings ignore, so a probe an append-only
   * key cannot remove never makes the store look used.
   */
  async probe(): Promise<void> {
    const key = this.key(`neuron-probe-${randomBytes(16).toString('hex')}`);
    const first = new Uint8Array(randomBytes(32)), second = new Uint8Array(randomBytes(32));
    if (await this.putKey(key, first) !== 'created') throw new SyncError('workspace', 'The S3 store setup check could not write a test object.');
    const again = await this.putKey(key, second);
    const there = await this.getKey(key, 64);
    await this.removeKey(key);
    if (again !== 'exists' || !there || !Buffer.from(there).equals(Buffer.from(first))) {
      throw new SyncError('no-conditional-writes', "This S3 store ignores conditional writes (If-None-Match), so it can't guarantee sync safely. Use AWS S3, Cloudflare R2, or a server that supports conditional writes.");
    }
  }

  destroy(): void { this.client.destroy(); }
}

export function createS3Store(config: S3StoreConfig, creds: S3Credentials, options: S3StoreOptions = {}): S3Store {
  return new S3Store(config, creds, options);
}

/** Refuse stores that would let a second writer replace an object. */
export async function probeS3Store(store: S3Store): Promise<void> {
  await store.probe();
}

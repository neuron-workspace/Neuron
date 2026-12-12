// OneDrive (Microsoft Graph, App Folder) and Dropbox (App folder) object stores and
// their base, RestStore (Google Drive: drive-store.ts) (Phase 3). Transport only: the same object names as the folder and S3 stores.
// Auth comes from `accessToken(stale?)`: given the token reference a 401 answered, it must
// return a fresh one (oauth.ts `accessToken`, single-flight refresh); a second 401
// is a sign-in failure, never a loop. Tokens and upload URLs never reach an error.
// All traffic follows sync-network (TLS only, pinned DNS, deadlines, retries).
import * as http from 'node:http';
import * as https from 'node:https';
import { parseEndpoint, pinnedAgents, backoff, isLoopbackAddress, NETWORK_DEFAULTS, type NetworkOptions, type PinnedAgents, type RetryOptions } from './sync-network';
import { checkListPrefix, checkObjectName, validObjectName, STORE_DIRS, SyncError, type OAuthStoreConfig, type ObjectStore } from './types';
import type { ProviderConfig } from './oauth';
import type { IssuedAccessToken } from './rpc';

export const graphProvider = (clientId: string): ProviderConfig => ({
  clientId, authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  scopes: ['Files.ReadWrite.AppFolder', 'offline_access'],
});
export const dropboxProvider = (clientId: string): ProviderConfig => ({
  clientId, authUrl: 'https://www.dropbox.com/oauth2/authorize', tokenUrl: 'https://api.dropboxapi.com/oauth2/token', revokeUrl: 'https://api.dropboxapi.com/2/auth/token/revoke',
  scopes: ['files.content.read', 'files.content.write', 'files.metadata.read'], extraAuthParams: { token_access_type: 'offline' },
});
export const driveProvider = (clientId: string): ProviderConfig => ({
  clientId, authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', revokeUrl: 'https://oauth2.googleapis.com/revoke',
  scopes: ['https://www.googleapis.com/auth/drive.file'], extraAuthParams: { access_type: 'offline', prompt: 'consent' },
});

export type AccessToken = (stale?: string) => Promise<string | IssuedAccessToken>;
export interface RestStoreOptions extends NetworkOptions { retry?: RetryOptions; apiOrigin?: string; contentOrigin?: string }
export const SIGN_IN_FAILED = 'Signing in to the sync store failed or expired. Sign in again to resume sync.';
const UNREACHABLE = 'Remote store could not be reached. Sync will try again.';
/** A server's Retry-After is honoured up to this; a longer wait is the next pass's job. */
const MAX_RETRY_AFTER_MS = 60_000;
const GRAPH_SIMPLE_MAX = 4 * 1024 * 1024;
/** Upload session fragments must be multiples of 320 KiB. */
const GRAPH_FRAGMENT = 10 * 320 * 1024;

/** `ambiguous`: an earlier attempt failed with an unknown outcome, so a write may already have landed. */
export type Reply = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; ambiguous?: boolean };
class HttpFailure extends Error { constructor(readonly delay: number) { super(UNREACHABLE); } }

function retryAfter(value: string | string[] | undefined): number {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text) return 0;
  const ms = /^\d+$/.test(text.trim()) ? Number(text) * 1000 : Date.parse(text) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS) : 0;
}

/** The store for a saved location. Origin overrides are refused unless they are loopback http (tests). */
export function createOAuthStore(config: OAuthStoreConfig, token: AccessToken, options: RestStoreOptions = {}): ObjectStore {
  for (const origin of [config.apiOrigin, config.contentOrigin]) {
    if (origin === undefined) continue;
    const url = parseEndpoint(origin);
    if (url.protocol !== 'http:' || !isLoopbackAddress(url.hostname.replace(/^\[|\]$/g, ''))) throw new SyncError('workspace', 'Only a local test server may replace the provider address.');
  }
  const opts = { ...options, apiOrigin: config.apiOrigin, contentOrigin: config.contentOrigin };
  if (config.kind === 'graph') return new GraphStore(token, opts);
  if (config.kind === 'dropbox') return new DropboxStore(token, opts);
  // Loaded here, not imported: drive-store.ts extends RestStore (a cycle at load time).
  if (config.kind === 'drive') return new (require('./drive-store') as typeof import('./drive-store')).DriveStore(token, opts);
  throw new SyncError('workspace', 'Unknown sync store kind.');
}

export class RestTransport {
  private agents = new Map<string, PinnedAgents>();
  constructor(private token: AccessToken, protected options: RestStoreOptions) {}

  private async accessToken(stale?: string): Promise<IssuedAccessToken> {
    let token: Awaited<ReturnType<AccessToken>>;
    try { token = await this.token(stale); } catch { throw new Error(SIGN_IN_FAILED); }
    const issued = typeof token === 'string' ? { accessToken: token, ref: token } : token;
    if (typeof issued?.accessToken !== 'string' || !issued.accessToken || typeof issued.ref !== 'string' || !issued.ref) throw new Error(SIGN_IN_FAILED);
    return issued;
  }

  /** One call: retries 429/5xx and network failures; a 401 refreshes the token once. */
  protected async request(url: string, method: string, body?: Uint8Array, headers: Record<string, string> = {}, limit = 1024 * 1024, auth = true): Promise<Reply> {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('Invalid remote store URL'); }
    if (parsed.username || parsed.password || parsed.hash) throw new Error('Invalid remote store URL');
    const origin = parseEndpoint(parsed.origin);
    let agent = this.agents.get(origin.origin);
    if (!agent) { agent = pinnedAgents(origin, this.options); this.agents.set(origin.origin, agent); }
    const opts = this.options.retry ?? {};
    const attempts = Math.max(1, opts.attempts ?? NETWORK_DEFAULTS.attempts);
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let token = auth ? await this.accessToken() : null, refreshed = false, ambiguous = false;
    for (let attempt = 1; ; attempt++) {
      let reply: Reply;
      try {
        const all = { 'Content-Length': String(body?.length ?? 0), ...headers, ...(token ? { Authorization: `Bearer ${token.accessToken}` } : {}) };
        reply = await this.send(parsed, agent, method, all, body, limit, opts.attemptMs ?? NETWORK_DEFAULTS.attemptMs);
        if (reply.status === 429 || reply.status >= 500 || this.retryable(reply)) throw new HttpFailure(retryAfter(reply.headers['retry-after']));
      } catch (error) {
        if (error instanceof SyncError) throw error;
        if (attempt >= attempts) throw new Error(UNREACHABLE);
        ambiguous = true;
        await sleep(Math.max(error instanceof HttpFailure ? error.delay : 0, backoff(attempt, opts)));
        continue;
      }
      if (reply.status !== 401 || !token) return { ...reply, ambiguous };
      if (refreshed) throw new Error(SIGN_IN_FAILED);
      refreshed = true; attempt--; // a refresh is not a retry
      token = await this.accessToken(token.ref);
    }
  }

  private send(url: URL, agent: PinnedAgents, method: string, headers: Record<string, string>, body: Uint8Array | undefined, limit: number, attemptMs: number): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const tls = url.protocol === 'https:';
      const req = (tls ? https : http).request(url, { method, headers, agent: tls ? agent.httpsAgent : agent.httpAgent, signal: AbortSignal.timeout(attemptMs) }, (res) => {
        const chunks: Buffer[] = []; let size = 0;
        const status = res.statusCode ?? 0;
        // maxBytes is enforced while streaming; error bodies are small.
        const bodyLimit = status >= 200 && status < 300 ? limit : 65536;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > bodyLimit) { res.destroy(new SyncError('size', 'Sync object exceeds its size limit')); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => { if (!res.complete) reject(new Error('Incomplete response')); else resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }); });
      });
      req.setTimeout(agent.idleMs, () => req.destroy(new Error('Request timed out')));
      req.on('socket', (socket) => {
        if (!socket.connecting) return;
        const timer = setTimeout(() => req.destroy(new Error('Connection timed out')), agent.connectMs);
        socket.once('connect', () => clearTimeout(timer)); socket.once('error', () => clearTimeout(timer));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  /** A provider-specific "slow down" answer, retried like 429 (Drive: 403 rateLimitExceeded). */
  protected retryable(_reply: Reply): boolean { return false; }
  protected json(reply: Reply): any { try { return JSON.parse(reply.body.toString()); } catch { throw new Error('Invalid remote store response'); } }
  /** The provider's error code (Graph `error.code`, Dropbox `error_summary`), or ''. */
  protected errorCode(reply: Reply): string {
    try { const data = JSON.parse(reply.body.toString()); const code = data?.error?.code ?? data?.error_summary; return typeof code === 'string' ? code : ''; } catch { return ''; }
  }
  protected ok(reply: Reply): void { if (reply.status < 200 || reply.status >= 300) throw new Error(`Remote store request failed (HTTP ${reply.status})`); }
  close(): void {
    for (const agent of this.agents.values()) { agent.httpAgent.destroy(); agent.httpsAgent.destroy(); }
    this.agents.clear();
  }
}

export abstract class RestStore extends RestTransport implements ObjectStore {
  protected checkRead(name: string, max: number): void { checkObjectName(name); if (!Number.isSafeInteger(max) || max < 0) throw new SyncError('size', 'Invalid read limit'); }
  protected checkRemove(name: string): void { checkObjectName(name); if (!name.startsWith('mailbox/')) throw new SyncError('name', 'Only mailbox objects may be removed'); }
  /** After an ambiguous write, the stored bytes decide: ours is 'created' (as S3Store), others 'exists', none null. */
  protected async settle(name: string, bytes: Uint8Array): Promise<'created' | 'exists' | null> {
    // Larger than ours means not ours: 'exists', not a size alarm.
    const there = await this.get(name, bytes.length).catch((e) => { if (e instanceof SyncError && e.code === 'size') return Buffer.alloc(0); throw e; });
    if (!there) return null;
    return Buffer.from(there).equals(Buffer.from(bytes)) ? 'created' : 'exists';
  }
  protected async conflict(r: Reply, name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    return r.ambiguous ? (await this.settle(name, bytes)) ?? 'exists' : 'exists';
  }
  protected keep(name: string, prefix: string, after?: string): boolean { return validObjectName(name) && name.startsWith(prefix) && (after === undefined || name > after); }

  abstract putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'>;
  abstract get(name: string, maxBytes: number): Promise<Uint8Array | null>;
  abstract list(prefix: string, startAfter?: string): Promise<string[]>;
  abstract remove(name: string): Promise<void>;
}

export class DropboxStore extends RestStore {
  private api: string; private content: string;
  constructor(token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.api = parseEndpoint(options.apiOrigin ?? 'https://api.dropboxapi.com').origin;
    this.content = parseEndpoint(options.contentOrigin ?? 'https://content.dropboxapi.com').origin;
  }
  private call(path: string, data: unknown): Promise<Reply> {
    return this.request(`${this.api}/2/files/${path}`, 'POST', Buffer.from(JSON.stringify(data)), { 'Content-Type': 'application/json' });
  }
  async putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    checkObjectName(name);
    // strict_conflict: a conflict even when the existing file has the same bytes.
    const arg = JSON.stringify({ path: `/${name}`, mode: 'add', autorename: false, mute: true, strict_conflict: true });
    const r = await this.request(`${this.content}/2/files/upload`, 'POST', bytes, { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': arg });
    if (r.status === 409 && this.errorCode(r).startsWith('path/conflict')) return this.conflict(r, name, bytes);
    this.ok(r); return 'created';
  }
  async get(name: string, max: number): Promise<Uint8Array | null> {
    this.checkRead(name, max);
    const r = await this.request(`${this.content}/2/files/download`, 'POST', undefined, { 'Dropbox-API-Arg': JSON.stringify({ path: `/${name}` }) }, max);
    if (r.status === 409 && this.errorCode(r).startsWith('path/not_found')) return null;
    this.ok(r); return r.body;
  }
  async list(prefix: string, after?: string): Promise<string[]> {
    checkListPrefix(prefix, after);
    const out: string[] = [], seen = new Set<string>();
    let r = await this.call('list_folder', { path: prefix ? `/${prefix.slice(0, -1)}` : '', recursive: true, limit: 2000 });
    if (r.status === 409 && this.errorCode(r).startsWith('path/not_found')) return [];
    for (;;) {
      this.ok(r);
      const page = this.json(r);
      if (!Array.isArray(page?.entries)) throw new Error('Invalid remote store response');
      for (const entry of page.entries) {
        const n = typeof entry?.path_lower === 'string' ? entry.path_lower.slice(1) : '';
        if (entry['.tag'] === 'file' && this.keep(n, prefix, after)) out.push(n);
      }
      if (!page.has_more) break;
      if (typeof page.cursor !== 'string' || seen.has(page.cursor)) throw new Error('Invalid remote store cursor');
      seen.add(page.cursor);
      r = await this.call('list_folder/continue', { cursor: page.cursor });
    }
    return [...new Set(out)].sort();
  }
  async remove(name: string): Promise<void> {
    this.checkRemove(name);
    const r = await this.call('delete_v2', { path: `/${name}` });
    if (r.status !== 403 && r.status !== 409) this.ok(r);
  }
}

export class GraphStore extends RestStore {
  private base: string;
  /** Folders known to exist, so each put does not re-create its parents. */
  private folders = new Set<string>();
  constructor(token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.base = `${parseEndpoint(options.apiOrigin ?? 'https://graph.microsoft.com').origin}/v1.0/me/drive/special/approot`;
  }
  private path(name: string): string { return `${this.base}:/${name.split('/').map(encodeURIComponent).join('/')}:`; }
  private async parents(name: string): Promise<void> {
    const parts = name.split('/'); parts.pop();
    let parent = '';
    for (const part of parts) {
      const folder = parent ? `${parent}/${part}` : part;
      if (!this.folders.has(folder)) {
        const url = parent ? `${this.path(parent)}/children` : `${this.base}/children`;
        const r = await this.request(url, 'POST', Buffer.from(JSON.stringify({ name: part, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' })), { 'Content-Type': 'application/json' });
        if (r.status !== 409) this.ok(r);
        this.folders.add(folder);
      }
      parent = folder;
    }
  }
  async putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    checkObjectName(name);
    await this.parents(name);
    const exists = (r: Reply) => r.status === 409 && this.errorCode(r) === 'nameAlreadyExists';
    if (bytes.length <= GRAPH_SIMPLE_MAX) {
      const r = await this.request(`${this.path(name)}/content?@microsoft.graph.conflictBehavior=fail`, 'PUT', bytes, { 'Content-Type': 'application/octet-stream' });
      if (exists(r)) return this.conflict(r, name, bytes);
      this.ok(r); return 'created';
    }
    const session = await this.request(`${this.path(name)}/createUploadSession`, 'POST', Buffer.from(JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } })), { 'Content-Type': 'application/json' });
    if (exists(session)) return 'exists';
    this.ok(session);
    const url = this.json(session)?.uploadUrl;
    if (typeof url !== 'string') throw new Error('Invalid upload session');
    for (let start = 0; start < bytes.length; start += GRAPH_FRAGMENT) {
      const end = Math.min(start + GRAPH_FRAGMENT, bytes.length);
      // The upload URL is pre-authenticated: no bearer token goes there.
      const r = await this.request(url, 'PUT', bytes.subarray(start, end), { 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}` }, 1024 * 1024, false);
      // Another writer finished first (409), or a retried last fragment finds the session gone.
      if (exists(r)) return this.conflict(r, name, bytes);
      if ((r.status === 404 || r.status === 416) && end === bytes.length && r.ambiguous) {
        const settled = await this.settle(name, bytes);
        if (settled) return settled;
      }
      this.ok(r);
    }
    return 'created';
  }
  async get(name: string, max: number): Promise<Uint8Array | null> {
    this.checkRead(name, max);
    let r = await this.request(`${this.path(name)}/content`, 'GET', undefined, {}, max);
    if (r.status === 404) return null;
    // Graph answers with a pre-authenticated download URL: no bearer token goes there.
    if (r.status === 302 && typeof r.headers.location === 'string') r = await this.request(r.headers.location, 'GET', undefined, {}, max, false);
    this.ok(r); return r.body;
  }
  async list(prefix: string, after?: string): Promise<string[]> {
    checkListPrefix(prefix, after);
    const out: string[] = [], seen = new Set<string>(), origin = new URL(this.base).origin;
    const queue = [prefix.slice(0, -1)];
    while (queue.length) {
      const dir = queue.shift()!;
      let url: unknown = `${dir ? this.path(dir) : this.base}/children`, first = true;
      while (url != null) {
        let parsed: URL;
        try { parsed = new URL(url as string); } catch { throw new Error('Invalid remote store cursor'); }
        if (parsed.origin !== origin || seen.has(parsed.href)) throw new Error('Invalid remote store cursor');
        seen.add(parsed.href);
        const r = await this.request(parsed.href, 'GET');
        if (first && r.status === 404) break; // the folder does not exist yet
        this.ok(r);
        const page = this.json(r);
        if (!Array.isArray(page?.value)) throw new Error('Invalid remote store response');
        for (const item of page.value) {
          if (typeof item?.name !== 'string') continue;
          const n = dir ? `${dir}/${item.name}` : item.name;
          if (item.folder) { if (STORE_DIRS.test(n)) queue.push(n); } else if (item.file && this.keep(n, prefix, after)) out.push(n);
        }
        url = page['@odata.nextLink']; first = false;
      }
    }
    return out.sort();
  }
  async remove(name: string): Promise<void> {
    this.checkRemove(name);
    const r = await this.request(this.path(name), 'DELETE');
    if (r.status !== 403 && r.status !== 404) this.ok(r);
  }
}

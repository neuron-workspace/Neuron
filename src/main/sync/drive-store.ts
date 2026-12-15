// Google Drive object store (Phase 3, P3d), scope drive.file only. One visible
// folder `Neuron Sync` holds every object as a flat file named with the full object
// name and tagged `appProperties.top` (first segment) for prefix listing. Drive allows
// duplicate names, so the object is the oldest copy (createdTime, then id by code
// unit): every device that lists the same copies picks the same one. A writer tags
// its copy with a one-off `operation` and lists again to resolve visible duplicates.
// Transport, the one 401 refresh, retries and limits come from RestStore.
import { randomUUID } from 'node:crypto';
import { parseEndpoint } from './sync-network';
import { checkListPrefix, checkObjectName, SyncError } from './types';
import { RestStore, type AccessToken, type Reply, type RestStoreOptions } from './rest-stores';

const FOLDER = 'Neuron Sync';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FOLDER_QUERY = `name = '${FOLDER}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
const FIELDS = 'nextPageToken,files(id,name,createdTime,size,appProperties)';
/** Commits reach 16 MiB: above this a resumable session carries the bytes. */
export const DRIVE_MULTIPART_MAX = 5 * 1024 * 1024;
/** Allow concurrent uploads a brief opportunity to become visible before checking. */
const SETTLE_MS = 3;
export const DRIVE_HIDDEN = 'Google Drive shows Neuron a "Neuron Sync" folder but none of its files. Drive may hide files another device created from this sign-in (drive.file access). See docs/sync/drive-spike.md.';
export const DRIVE_NO_FOLDER = 'This Google Drive has no "Neuron Sync" folder. Set up sync on the other device first, or sign in with the account that holds it.';

type DriveFile = { id: string; name: string; createdTime: number; size: number | null; operation?: string };
const quote = (value: string) => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
/** Oldest first; ties by id in code-unit order, the same on every device and locale. */
export const olderFirst = (a: { createdTime: number; id: string }, b: { createdTime: number; id: string }) =>
  a.createdTime - b.createdTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));

export class DriveStore extends RestStore {
  private origin: string;
  private folderId?: string;
  private creating?: Promise<string>;
  constructor(token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.origin = parseEndpoint(options.apiOrigin ?? 'https://www.googleapis.com').origin;
  }

  /** Drive answers rate limits with 403 as well as 429. */
  protected retryable(r: Reply): boolean {
    if (r.status !== 403) return false;
    try { return /^(user)?RateLimitExceeded$/i.test(JSON.parse(r.body.toString())?.error?.errors?.[0]?.reason ?? ''); } catch { return false; }
  }

  private url(path: string, params: Record<string, string> = {}): string {
    return `${this.origin}${path}${Object.keys(params).length ? `?${new URLSearchParams(params)}` : ''}`;
  }

  /** Every page of a query, oldest first. */
  private async files(q: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [], seen = new Set<string>();
    let pageToken = '';
    do {
      const r = await this.request(this.url('/drive/v3/files', { q, fields: FIELDS, pageSize: '1000', spaces: 'drive', ...(pageToken ? { pageToken } : {}) }), 'GET');
      this.ok(r);
      const page = this.json(r);
      if (!Array.isArray(page?.files)) throw new Error('Invalid remote store response');
      for (const f of page.files) {
        const createdTime = typeof f?.createdTime === 'string' ? Date.parse(f.createdTime) : NaN;
        if (typeof f?.id !== 'string' || !f.id || typeof f.name !== 'string' || !Number.isFinite(createdTime)) throw new Error('Invalid remote store response');
        const size = f.size === undefined ? null : Number(f.size);
        const operation = f.appProperties?.operation;
        out.push({ id: f.id, name: f.name, createdTime, size: Number.isSafeInteger(size) ? size : null, ...(typeof operation === 'string' ? { operation } : {}) });
      }
      pageToken = page.nextPageToken ?? '';
      if (typeof pageToken !== 'string' || (pageToken && seen.has(pageToken))) throw new Error('Invalid remote store cursor');
      seen.add(pageToken);
    } while (pageToken);
    return out.sort(olderFirst);
  }

  /** The folder's id, or null when there is none: reads never create it. A miss is not cached. */
  private async findFolder(): Promise<string | null> {
    if (this.folderId) return this.folderId;
    const found = await this.files(FOLDER_QUERY);
    return found.length ? (this.folderId = found[0].id) : null;
  }

  /** Find or create the folder (one creation at a time per store). */
  private async folder(): Promise<string> {
    const id = await this.findFolder();
    if (id) return id;
    this.creating ??= (async () => {
      const operation = randomUUID();
      const meta = { name: FOLDER, mimeType: FOLDER_MIME, appProperties: { operation } };
      const r = await this.request(this.url('/drive/v3/files', { fields: 'id' }), 'POST', Buffer.from(JSON.stringify(meta)), { 'Content-Type': 'application/json; charset=UTF-8' });
      const { winner } = await this.claim(FOLDER_QUERY, operation, r);
      return (this.folderId = winner.id);
    })().finally(() => { this.creating = undefined; });
    return this.creating;
  }

  private namedQuery(folder: string, name: string): string {
    return `'${quote(folder)}' in parents and name = '${quote(name)}' and trashed = false`;
  }

  private async deleteFile(id: string): Promise<void> {
    const r = await this.request(this.url(`/drive/v3/files/${encodeURIComponent(id)}`), 'DELETE');
    if (r.status !== 403 && r.status !== 404) this.ok(r);
  }

  /**
   * After a create: wait, list the copies, keep the oldest. Ours is the winner only
   * if the oldest carries our `operation`; every other copy of ours is deleted. After
   * an answer that was lost (ambiguous), the listing decides, not the reply.
   */
  private async claim(q: string, operation: string, r: Reply): Promise<{ winner: DriveFile; mine: boolean }> {
    let id: string | null = null;
    if (r.status >= 200 && r.status < 300) {
      id = this.json(r)?.id;
      if (typeof id !== 'string' || !id) throw new Error('Invalid remote store response');
    } else if (!r.ambiguous) this.ok(r);
    await settle();
    const found = await this.files(q), winner = found[0];
    if (!winner) { this.ok(r); throw new Error('Could not find the uploaded sync object.'); }
    const losers = new Set(found.filter((f) => f.operation === operation && f.id !== winner.id).map((f) => f.id));
    if (id && id !== winner.id) losers.add(id);
    for (const loser of losers) await this.deleteFile(loser);
    return { winner, mine: winner.operation === operation };
  }

  private upload(meta: object, bytes: Uint8Array): Promise<Reply> {
    const boundary = `neuron_${randomUUID().replace(/-/g, '')}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from(bytes), Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.request(this.url('/upload/drive/v3/files', { uploadType: 'multipart', fields: 'id' }), 'POST', body, { 'Content-Type': `multipart/related; boundary=${boundary}` });
  }

  private async resumable(meta: object, bytes: Uint8Array): Promise<Reply> {
    const start = await this.request(this.url('/upload/drive/v3/files', { uploadType: 'resumable', fields: 'id' }), 'POST', Buffer.from(JSON.stringify(meta)),
      { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(bytes.length) });
    this.ok(start);
    const location = start.headers.location;
    let session: URL;
    try { session = new URL(typeof location === 'string' ? location : ''); } catch { throw new Error('Invalid upload session'); }
    // The session is on the API origin; the bearer token never goes anywhere else.
    if (session.origin !== this.origin) throw new Error('Invalid upload session');
    return this.request(session.href, 'PUT', bytes, { 'Content-Type': 'application/octet-stream' });
  }

  async putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    checkObjectName(name);
    const folder = await this.folder(), q = this.namedQuery(folder, name);
    // Any copy, same bytes or not, is 'exists': the engine compares what it reads.
    if ((await this.files(q)).length) return 'exists';
    const operation = randomUUID();
    const meta = { name, parents: [folder], appProperties: { top: name.split('/')[0], operation } };
    const r = bytes.length <= DRIVE_MULTIPART_MAX ? await this.upload(meta, bytes) : await this.resumable(meta, bytes);
    return (await this.claim(q, operation, r)).mine ? 'created' : 'exists';
  }

  async get(name: string, max: number): Promise<Uint8Array | null> {
    this.checkRead(name, max);
    const folder = await this.findFolder();
    if (!folder) return null;
    const file = (await this.files(this.namedQuery(folder, name)))[0];
    if (!file) return null;
    if (file.size !== null && file.size > max) throw new SyncError('size', 'Sync object exceeds its size limit');
    const r = await this.request(this.url(`/drive/v3/files/${encodeURIComponent(file.id)}`, { alt: 'media' }), 'GET', undefined, {}, max);
    if (r.status === 404) return null;
    this.ok(r); return r.body;
  }

  async list(prefix: string, after?: string): Promise<string[]> {
    checkListPrefix(prefix, after);
    const folder = await this.findFolder();
    if (!folder) return [];
    const top = prefix.split('/')[0];
    const q = `'${quote(folder)}' in parents and trashed = false${top ? ` and appProperties has { key='top' and value='${quote(top)}' }` : ''}`;
    return [...new Set((await this.files(q)).map((f) => f.name).filter((n) => this.keep(n, prefix, after)))].sort();
  }

  async remove(name: string): Promise<void> {
    this.checkRemove(name);
    const folder = await this.findFolder();
    if (!folder) return;
    for (const file of await this.files(this.namedQuery(folder, name))) await this.deleteFile(file.id);
  }

  /** Why a join finds no manifest: no folder, or a folder whose files this sign-in cannot see. */
  async missingManifest(): Promise<string | null> {
    const folder = await this.findFolder();
    if (!folder) return DRIVE_NO_FOLDER;
    return (await this.files(`'${quote(folder)}' in parents and trashed = false`)).length ? null : DRIVE_HIDDEN;
  }
}

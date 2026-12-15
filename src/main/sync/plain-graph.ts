import { randomUUID } from 'node:crypto';
import { RestTransport, type AccessToken, type RestStoreOptions } from './rest-stores';
import { MAX_PAGE_BYTES, MAX_ROWS, childOf, pageCursor, strongTag, type CloudEntry, type CloudFile, type WritableCloudFiles, type WriteCondition } from './plain-cloud-client';

const jsonHeaders = { 'Content-Type': 'application/json' };
const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const allowedDownload = /(^|\.)(?:1drv\.com|sharepoint\.com|sharepointonline\.com|onedrive\.com|storage\.live\.com)$/i;
const driveItemId = /^[\w!-][\w.!-]{0,255}$/;

export class GraphFiles extends RestTransport implements WritableCloudFiles {
  private readonly origin: string;
  private readonly drive: string;
  private root = '';
  constructor(private readonly folder: string, token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.origin = options.apiOrigin ?? 'https://graph.microsoft.com';
    this.drive = `${this.origin}/v1.0/me/drive`;
  }

  async open(): Promise<string> {
    const reply = await this.request(`${this.drive}/root:/${encoded(this.folder)}:`, 'GET');
    this.ok(reply);
    const link = this.json(reply);
    const entry = link?.remoteItem ?? link;
    const driveId = entry?.parentReference?.driveId;
    if (!entry?.folder || typeof entry.id !== 'string' || !driveItemId.test(entry.id) || typeof driveId !== 'string' || !driveItemId.test(driveId)) throw new Error('Choose an existing folder in your OneDrive.');
    this.root = `${this.origin}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(entry.id)}`;
    return JSON.stringify([driveId, entry.id]);
  }

  private path(path: string): string { return path ? `${this.root}:/${encoded(path)}:` : this.root; }

  async propfind(dir: string): Promise<CloudEntry[]> {
    const seen = new Set<string>();
    const out: CloudEntry[] = [];
    let url = `${this.path(dir)}/children?$select=name,file,folder,remoteItem&$top=200`;
    while (url) {
      const reply = await this.request(url, 'GET', undefined, {}, MAX_PAGE_BYTES);
      this.ok(reply);
      const page = this.json(reply);
      if (!Array.isArray(page?.value)) throw new Error('Invalid OneDrive listing.');
      for (const item of page.value) {
        if (!item?.remoteItem && (item?.folder || item?.file)) out.push({ path: childOf(dir, item.name), collection: !!item.folder });
        if (out.length > MAX_ROWS) throw new Error('Too many OneDrive files.');
      }
      if (page['@odata.nextLink'] == null) return out;
      url = pageCursor(page['@odata.nextLink'], seen);
      if (new URL(url).origin !== this.origin) throw new Error('Invalid OneDrive listing cursor.');
    }
    return out;
  }

  private async metadata(path: string): Promise<{ id: string; etag: string } | null> {
    const reply = await this.request(`${this.path(path)}?$select=id,eTag,file,remoteItem`, 'GET');
    if (reply.status === 404) return null;
    this.ok(reply);
    const item = this.json(reply);
    if (!item?.file || item.remoteItem || typeof item.id !== 'string' || !strongTag(item.eTag)) throw new Error('OneDrive did not return a readable file with a strong ETag.');
    return { id: item.id, etag: item.eTag };
  }

  async get(path: string, maxBytes: number): Promise<CloudFile | null> {
    const before = await this.metadata(path);
    if (!before) return null;
    let reply = await this.request(`${this.path(path)}/content`, 'GET', undefined, {}, maxBytes);
    if (reply.status === 404) return null;
    if (reply.status === 302 && typeof reply.headers.location === 'string') {
      const url = new URL(reply.headers.location);
      if (!(this.options.apiOrigin && url.origin === this.origin) && (url.protocol !== 'https:' || url.port || !allowedDownload.test(url.hostname))) throw new Error('Invalid OneDrive download address.');
      reply = await this.request(url.href, 'GET', undefined, {}, maxBytes, false);
    }
    this.ok(reply);
    const after = await this.metadata(path);
    if (after?.id !== before.id || after.etag !== before.etag) throw new Error('A file changed while downloading from OneDrive.');
    return { bytes: reply.body, etag: before.etag };
  }

  async put(path: string, bytes: Uint8Array, condition: WriteCondition): Promise<boolean> {
    const create = 'ifNoneMatch' in condition;
    if (!create && !strongTag(condition.ifMatch)) throw new Error('Invalid OneDrive ETag.');
    const reply = await this.request(`${this.path(path)}/content${create ? '?@microsoft.graph.conflictBehavior=fail' : ''}`, 'PUT', bytes, {
      'Content-Type': 'application/octet-stream',
      ...(create ? { 'If-None-Match': '*' } : { 'If-Match': condition.ifMatch }),
    });
    if (reply.status === 412 || (create && reply.status === 409 && this.errorCode(reply) === 'nameAlreadyExists')) return false;
    this.ok(reply);
    return true;
  }

  async mkcol(path: string): Promise<void> {
    const slash = path.lastIndexOf('/');
    const body = { name: path.slice(slash + 1), folder: {}, '@microsoft.graph.conflictBehavior': 'fail' };
    this.ok(await this.request(`${this.path(slash < 0 ? '' : path.slice(0, slash))}/children`, 'POST', Buffer.from(JSON.stringify(body)), jsonHeaders));
  }

  /** A validation request never exercises a user's files. Only the fresh, random probe is touched. */
  async probe(): Promise<void> {
    const path = `.neuron-sync-probe-${randomUUID()}.tmp`;
    const initial = Buffer.from('first'), updated = Buffer.from('next'), stale = Buffer.from('stale');
    const refused = () => new Error('This OneDrive folder did not enforce conditional uploads. Sync stopped to protect its files.');
    if (!await this.put(path, initial, { ifNoneMatch: '*' })) throw refused();
    try {
      const first = await this.get(path, 32);
      if (!first || await this.put(path, stale, { ifNoneMatch: '*' })) throw refused();
      if (!await this.put(path, updated, { ifMatch: first.etag })) throw refused();
      const current = await this.get(path, 32);
      if (!current || first.etag === current.etag || await this.put(path, stale, { ifMatch: first.etag })) throw refused();
      const final = await this.get(path, 32);
      if (!final || !Buffer.from(final.bytes).equals(updated)) throw refused();
    } finally {
      const file = await this.metadata(path);
      if (file) this.ok(await this.request(this.path(path), 'DELETE', undefined, { 'If-Match': file.etag }));
    }
  }
}

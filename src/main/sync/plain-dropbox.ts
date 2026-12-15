import { RestTransport, type AccessToken, type RestStoreOptions } from './rest-stores';
import { MAX_PAGE_BYTES, MAX_ROWS, childOf, pageCursor, type CloudEntry, type CloudFile, type WritableCloudFiles, type WriteCondition } from './plain-cloud-client';

const asciiJson = (value: unknown) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const revision = /^"([a-f\d]{9,128})"$/i;

export class DropboxFiles extends RestTransport implements WritableCloudFiles {
  private readonly api: string;
  private readonly content: string;
  constructor(private readonly folder: string, token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.api = options.apiOrigin ?? 'https://api.dropboxapi.com';
    this.content = options.contentOrigin ?? 'https://content.dropboxapi.com';
  }

  private path(name: string): string { return `/${this.folder}${name ? `/${name}` : ''}`; }
  private call(method: string, args: unknown) {
    return this.request(`${this.api}/2/files/${method}`, 'POST', Buffer.from(JSON.stringify(args)), { 'Content-Type': 'application/json' }, MAX_PAGE_BYTES);
  }

  async open(): Promise<string> {
    const reply = await this.call('get_metadata', { path: this.path('') });
    this.ok(reply);
    const root = this.json(reply);
    if (root?.['.tag'] !== 'folder' || typeof root.id !== 'string' || !root.id.startsWith('id:')) throw new Error('Choose an existing Dropbox folder.');
    return root.id;
  }

  async propfind(dir: string): Promise<CloudEntry[]> {
    const seen = new Set<string>();
    const out: CloudEntry[] = [];
    let reply = await this.call('list_folder', { path: this.path(dir), recursive: false, limit: 500 });
    for (;;) {
      this.ok(reply);
      const page = this.json(reply);
      if (!Array.isArray(page?.entries) || typeof page.has_more !== 'boolean') throw new Error('Invalid Dropbox listing.');
      for (const item of page.entries) {
        const tag = item?.['.tag'];
        if (tag === 'folder' || tag === 'file') out.push({ path: childOf(dir, item.name), collection: tag === 'folder' });
        if (out.length > MAX_ROWS) throw new Error('Too many Dropbox files.');
      }
      if (!page.has_more) return out;
      reply = await this.call('list_folder/continue', { cursor: pageCursor(page.cursor, seen) });
    }
  }

  async get(path: string, maxBytes: number): Promise<CloudFile | null> {
    const reply = await this.request(`${this.content}/2/files/download`, 'POST', undefined, { 'Dropbox-API-Arg': asciiJson({ path: this.path(path) }) }, maxBytes);
    if (reply.status === 409 && this.errorCode(reply).startsWith('path/not_found')) return null;
    this.ok(reply);
    const metadata = reply.headers['dropbox-api-result'];
    let etag = '';
    try { const { rev } = JSON.parse(typeof metadata === 'string' ? metadata : ''); if (typeof rev === 'string') etag = `"${rev}"`; } catch { /* checked below */ }
    if (!revision.test(etag)) throw new Error('Dropbox did not return a file revision.');
    return { bytes: reply.body, etag };
  }

  async put(path: string, bytes: Uint8Array, condition: WriteCondition): Promise<boolean> {
    const old = 'ifMatch' in condition ? revision.exec(condition.ifMatch)?.[1] : undefined;
    if ('ifMatch' in condition && !old) throw new Error('Invalid Dropbox revision.');
    const mode = old ? { '.tag': 'update', update: old } : 'add';
    const reply = await this.request(`${this.content}/2/files/upload`, 'POST', bytes, {
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': asciiJson({ path: this.path(path), mode, autorename: false, mute: true, strict_conflict: true }),
    });
    if (reply.status === 409 && this.errorCode(reply).startsWith('path/conflict')) return false;
    this.ok(reply);
    return true;
  }

  async mkcol(path: string): Promise<void> {
    this.ok(await this.call('create_folder_v2', { path: this.path(path), autorename: false }));
  }

  async revoke(): Promise<void> {
    this.ok(await this.request(`${this.api}/2/auth/token/revoke`, 'POST'));
  }
}

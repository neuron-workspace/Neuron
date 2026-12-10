import { RestTransport, type AccessToken, type Reply, type RestStoreOptions } from './rest-stores';
import { MAX_PAGE_BYTES, MAX_ROWS, childOf, pageCursor, type CloudEntry, type CloudFile, type CloudFiles } from './plain-cloud-client';

const folderMime = 'application/vnd.google-apps.folder';
const idPattern = /^[\w-]{1,160}$/;
type Item = { id: string; name: string; version: string };

/** Pull ordinary files from a selected Drive folder. Drive permits equal names in one folder. */
export class DriveFiles extends RestTransport implements CloudFiles {
  private readonly base: string;
  private readonly items = new Map<string, Item>();
  constructor(private readonly folder: string, token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.base = `${options.apiOrigin ?? 'https://www.googleapis.com'}/drive/v3/files`;
  }

  protected override retryable(reply: Reply): boolean {
    return reply.status === 403 && /rateLimitExceeded/i.test(reply.body.toString());
  }

  private itemUrl(id: string, params: Record<string, string>): string {
    return `${this.base}/${encodeURIComponent(id)}?${new URLSearchParams({ ...params, supportsAllDrives: 'true' })}`;
  }

  async open(): Promise<string> {
    const reply = await this.request(this.itemUrl(this.folder, { fields: 'id,mimeType,trashed' }), 'GET');
    this.ok(reply);
    const item = this.json(reply);
    if (item?.id !== this.folder || item.mimeType !== folderMime || item.trashed) throw new Error('Choose an existing Google Drive folder.');
    this.items.clear();
    return this.folder;
  }

  async propfind(dir: string): Promise<CloudEntry[]> {
    const parent = dir ? this.items.get(dir)?.id : this.folder;
    if (!parent || !idPattern.test(parent)) throw new Error('Invalid Google Drive folder.');
    const out: CloudEntry[] = [], seen = new Set<string>();
    const params = new URLSearchParams({
      q: `'${parent}' in parents and trashed = false`, pageSize: '100',
      fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,version)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    for (;;) {
      const reply = await this.request(`${this.base}?${params}`, 'GET', undefined, {}, MAX_PAGE_BYTES);
      this.ok(reply);
      const page = this.json(reply);
      if (!Array.isArray(page?.files) || page.incompleteSearch) throw new Error('Incomplete Google Drive listing.');
      for (const item of page.files) {
        if (typeof item?.id !== 'string' || !idPattern.test(item.id) || typeof item.mimeType !== 'string' || typeof item.version !== 'string' || !/^\d{1,32}$/.test(item.version)) throw new Error('Invalid Google Drive listing.');
        if (item.mimeType !== folderMime && item.mimeType.startsWith('application/vnd.google-apps.')) continue;
        const path = childOf(dir, item.name);
        if (this.items.has(path)) throw new Error(`Multiple Google Drive items are named ${path}. Give them distinct names to resume.`);
        this.items.set(path, { id: item.id, name: item.name, version: item.version });
        out.push({ path, collection: item.mimeType === folderMime });
        if (out.length > MAX_ROWS) throw new Error('Too many Google Drive files.');
      }
      if (page.nextPageToken == null) return out;
      params.set('pageToken', pageCursor(page.nextPageToken, seen));
    }
  }

  async get(path: string, maxBytes: number): Promise<CloudFile | null> {
    const item = this.items.get(path);
    if (!item) return null;
    const reply = await this.request(this.itemUrl(item.id, { alt: 'media' }), 'GET', undefined, {}, maxBytes);
    if (reply.status === 404) return null;
    this.ok(reply);
    const meta = await this.request(this.itemUrl(item.id, { fields: 'id,name,version,parents,trashed' }), 'GET');
    this.ok(meta);
    const fresh = this.json(meta);
    const slash = path.lastIndexOf('/');
    const parent = slash < 0 ? this.folder : this.items.get(path.slice(0, slash))?.id;
    if (fresh?.id !== item.id || fresh.name !== item.name || fresh.version !== item.version || fresh.trashed || !Array.isArray(fresh.parents) || !fresh.parents.includes(parent)) throw new Error('A file changed while downloading from Google Drive.');
    return { bytes: reply.body, etag: `"${item.id}:${item.version}"` };
  }
}

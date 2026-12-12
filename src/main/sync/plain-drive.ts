import { createHash } from 'node:crypto';
import { RestTransport, type AccessToken, type Reply, type RestStoreOptions } from './rest-stores';
import { MAX_PAGE_BYTES, MAX_ROWS, childOf, pageCursor, type CloudEntry, type CloudFile, type CloudFiles } from './plain-cloud-client';

const folderMime = 'application/vnd.google-apps.folder';
const idPattern = /^[\w-]{1,160}$/;
const itemFields = 'id,name,mimeType,version,sha256Checksum';
type DriveItem = { id: string; name: string; mimeType: string; version: string; sha256Checksum?: string };

function driveItem(raw: Record<string, unknown>): DriveItem {
  const { id, name, mimeType, version, sha256Checksum } = raw ?? {};
  if (typeof id !== 'string' || !idPattern.test(id) || typeof name !== 'string' ||
      typeof mimeType !== 'string' || typeof version !== 'string' || !/^\d{1,32}$/.test(version)) {
    throw new Error('Invalid Google Drive listing.');
  }
  const digest = typeof sha256Checksum === 'string' && /^[a-f0-9]{64}$/.test(sha256Checksum) ? sha256Checksum : undefined;
  return { id, name, mimeType, version, sha256Checksum: digest };
}

/** Drive names are non-unique and conditional content replacement is unverified. Import only. */
export class DriveFiles extends RestTransport implements CloudFiles {
  private readonly base: string;
  private readonly items = new Map<string, DriveItem & { parent: string }>();
  private readonly folders = new Map<string, string>();
  private driveId?: string;
  private rows = 0;

  constructor(private readonly folder: string, token: AccessToken, options: RestStoreOptions = {}) {
    super(token, options);
    this.base = `${new URL(options.apiOrigin ?? 'https://www.googleapis.com').origin}/drive/v3/files`;
  }

  protected override retryable(reply: Reply): boolean {
    return reply.status === 403 && /rateLimitExceeded/i.test(reply.body.toString());
  }

  private itemUrl(id: string, params: Record<string, string>): string {
    return `${this.base}/${encodeURIComponent(id)}?${new URLSearchParams({ ...params, supportsAllDrives: 'true' })}`;
  }

  async open(): Promise<string> {
    const reply = await this.request(this.itemUrl(this.folder, { fields: 'id,mimeType,trashed,driveId' }), 'GET');
    this.ok(reply);
    const item = this.json(reply);
    if (item?.id !== this.folder || item.mimeType !== folderMime || item.trashed) throw new Error('Choose an existing Google Drive folder.');
    if (item.driveId != null && (typeof item.driveId !== 'string' || !idPattern.test(item.driveId))) throw new Error('Invalid Google Drive identity.');
    this.driveId = item.driveId;
    this.items.clear();
    this.folders.clear();
    this.folders.set('', this.folder);
    this.rows = 0;
    return this.folder;
  }

  private async children(parent: string): Promise<DriveItem[]> {
    if (!idPattern.test(parent)) throw new Error('Invalid Google Drive folder.');
    const rows = new Map<string, DriveItem>();
    const seen = new Set<string>();
    const params = new URLSearchParams({
      q: `'${parent}' in parents and trashed = false`, pageSize: '100', fields: `nextPageToken,incompleteSearch,files(${itemFields})`,
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    if (this.driveId) { params.set('corpora', 'drive'); params.set('driveId', this.driveId); }
    for (;;) {
      const reply = await this.request(`${this.base}?${params}`, 'GET', undefined, {}, MAX_PAGE_BYTES);
      this.ok(reply);
      const page = this.json(reply);
      if (!Array.isArray(page?.files) || page.incompleteSearch) throw new Error('Incomplete Google Drive listing.');
      for (const raw of page.files) {
        if (++this.rows > MAX_ROWS) throw new Error('Too many Google Drive entries.');
        const item = driveItem(raw);
        if (item.mimeType !== folderMime && item.mimeType.startsWith('application/vnd.google-apps.')) continue;
        const first = rows.get(item.id);
        if (first && (first.version !== item.version || first.name !== item.name)) throw new Error('Google Drive changed during listing. Sync will try again.');
        rows.set(item.id, item);
      }
      if (page.nextPageToken == null) return [...rows.values()];
      params.set('pageToken', pageCursor(page.nextPageToken, seen));
    }
  }

  async propfind(dir: string): Promise<CloudEntry[]> {
    const parent = this.folders.get(dir);
    if (!parent) throw new Error('Invalid Google Drive folder.');
    if (dir === '') this.rows = 0;
    const out: CloudEntry[] = [];
    const names = new Set<string>();
    for (const item of await this.children(parent)) {
      const path = childOf(dir, item.name);
      if (names.has(path)) throw new Error(`Multiple Google Drive items are named ${path}. Give conflicts distinct names and move history outside the synced folder.`);
      names.add(path);
      const collection = item.mimeType === folderMime;
      if (collection) this.folders.set(path, item.id);
      else this.items.set(path, { ...item, parent });
      out.push({ path, collection });
    }
    return out;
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
    if (fresh?.id !== item.id || fresh.name !== item.name || fresh.version !== item.version || fresh.trashed ||
        !Array.isArray(fresh.parents) || !fresh.parents.includes(item.parent) ||
        (item.sha256Checksum && createHash('sha256').update(reply.body).digest('hex') !== item.sha256Checksum)) {
      throw new Error('A file changed while downloading from Google Drive.');
    }
    return { bytes: reply.body, etag: `"${item.id}:${item.version}"` };
  }
}

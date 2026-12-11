import { randomUUID } from 'node:crypto';
import { RestTransport, type AccessToken, type Reply, type RestStoreOptions } from './rest-stores';
import { MAX_PAGE_BYTES, MAX_ROWS, childOf, pageCursor, type CloudEntry, type CloudFile, type CloudFiles, type WriteCondition } from './plain-cloud-client';
import { driveDigest, driveFolderMime, driveIdPattern, driveItem, projectDriveFiles, type DriveItem } from './plain-drive-revisions';
import { unsafePath } from './path-policy';

const itemFields = 'id,name,mimeType,version,headRevisionId,sha256Checksum,properties';
const metadataFields = `${itemFields},parents,trashed`;
const multipartMax = 5 * 1024 * 1024;
const binaryMime = 'application/octet-stream';
type CreateItem = { id: string; name: string; parents: string[]; mimeType: string; properties?: Record<string, string> };

export class DriveFiles extends RestTransport implements CloudFiles {
  private readonly origin: string;
  private readonly base: string;
  private readonly writable: boolean;
  private readonly items = new Map<string, DriveItem>();
  private readonly folders = new Map<string, string[]>();
  private driveId?: string;
  private rows = 0;
  readonly put?: (path: string, bytes: Uint8Array, condition: WriteCondition) => Promise<boolean>;
  readonly mkcol?: (path: string) => Promise<void>;

  constructor(private readonly folder: string, token: AccessToken, options: RestStoreOptions & { driveWrite?: true } = {}) {
    super(token, options);
    this.origin = new URL(options.apiOrigin ?? 'https://www.googleapis.com').origin;
    this.base = `${this.origin}/drive/v3/files`;
    this.writable = options.driveWrite === true;
    if (this.writable) {
      this.put = this.append.bind(this);
      this.mkcol = this.createFolder.bind(this);
    }
  }

  protected override retryable(reply: Reply): boolean {
    return reply.status === 403 && /rateLimitExceeded/i.test(reply.body.toString());
  }

  private itemUrl(id: string, params: Record<string, string>): string {
    return `${this.base}/${encodeURIComponent(id)}?${new URLSearchParams({ ...params, supportsAllDrives: 'true' })}`;
  }

  async open(): Promise<string> {
    const fields = this.writable ? 'id,mimeType,trashed,driveId,capabilities(canAddChildren)' : 'id,mimeType,trashed,driveId';
    const reply = await this.request(this.itemUrl(this.folder, { fields }), 'GET');
    this.ok(reply);
    const item = this.json(reply);
    if (item?.id !== this.folder || item.mimeType !== driveFolderMime || item.trashed) throw new Error('Choose an existing Google Drive folder.');
    if (this.writable && item.capabilities?.canAddChildren !== true) throw new Error('Google Drive sync needs permission to add files to the selected folder.');
    if (item.driveId != null && (typeof item.driveId !== 'string' || !driveIdPattern.test(item.driveId))) throw new Error('Invalid Google Drive identity.');
    this.driveId = item.driveId;
    this.items.clear();
    this.folders.clear();
    this.folders.set('', [this.folder]);
    this.rows = 0;
    return this.folder;
  }

  private async children(parent: string): Promise<DriveItem[]> {
    if (!driveIdPattern.test(parent)) throw new Error('Invalid Google Drive folder.');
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
        if (++this.rows > MAX_ROWS) throw new Error('Too many Google Drive files and revisions.');
        const item = driveItem(raw, parent);
        if (item.mime !== driveFolderMime && item.mime.startsWith('application/vnd.google-apps.')) continue;
        const first = rows.get(item.id);
        if (first && (first.version !== item.version || first.name !== item.name)) throw new Error('Google Drive changed during listing. Sync will try again.');
        rows.set(item.id, item);
      }
      if (page.nextPageToken == null) return [...rows.values()];
      params.set('pageToken', pageCursor(page.nextPageToken, seen));
    }
  }

  async propfind(dir: string): Promise<CloudEntry[]> {
    const parents = this.folders.get(dir);
    if (!parents) throw new Error('Invalid Google Drive folder.');
    if (dir === '') this.rows = 0;
    const files = new Map<string, DriveItem[]>();
    const folders = new Map<string, string[]>();
    for (const parent of parents) {
      for (const item of await this.children(parent)) {
        const path = childOf(dir, item.name);
        const siblings = files.get(path) ?? [];
        const ids = folders.get(path) ?? [];
        if ((!this.writable && (siblings.length || ids.length)) ||
            (item.mime === driveFolderMime ? siblings.length : ids.length)) {
          throw new Error(`Multiple Google Drive items are named ${path}. Give them distinct names to resume.`);
        }
        if (item.mime === driveFolderMime) { ids.push(item.id); folders.set(path, ids); }
        else { siblings.push(item); files.set(path, siblings); }
      }
    }
    const out: CloudEntry[] = [];
    for (const [path, ids] of folders) {
      this.folders.set(path, ids.sort());
      out.push({ path, collection: true });
    }
    const projected = this.writable ? projectDriveFiles(dir, files, folders.keys()) : new Map([...files].map(([path, [item]]) => [path, item]));
    for (const [path, item] of projected) {
      this.items.set(path, item);
      out.push({ path, collection: false });
    }
    return out;
  }

  private etag(item: DriveItem): string {
    return this.writable ? `"${item.tag}"` : `"${item.id}:${item.version}"`;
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
        !Array.isArray(fresh.parents) || !fresh.parents.includes(item.parent) || (item.digest && driveDigest(reply.body) !== item.digest)) {
      throw new Error('A file changed while downloading from Google Drive.');
    }
    return { bytes: reply.body, etag: this.etag(item) };
  }

  private destination(path: string): { name: string; parent: string } {
    if (unsafePath(path)) throw new Error('Invalid Google Drive path.');
    const slash = path.lastIndexOf('/');
    const parent = this.folders.get(slash < 0 ? '' : path.slice(0, slash))?.[0];
    if (!parent) throw new Error('Invalid Google Drive destination folder.');
    return { name: path.slice(slash + 1), parent };
  }

  private async newId(): Promise<string> {
    const reply = await this.request(`${this.base}/generateIds?count=1&space=drive&type=files`, 'GET');
    this.ok(reply);
    const id = this.json(reply)?.ids?.[0];
    if (typeof id !== 'string' || !driveIdPattern.test(id)) throw new Error('Google Drive did not reserve a file ID.');
    return id;
  }

  private async append(path: string, bytes: Uint8Array, condition: WriteCondition): Promise<boolean> {
    const previous = this.items.get(path);
    if (this.folders.has(path) || ('ifMatch' in condition ? !previous || this.etag(previous) !== condition.ifMatch : !!previous)) return false;
    const { name, parent } = this.destination(path);
    const digest = driveDigest(bytes);
    const item = await this.create({
      id: await this.newId(), name: previous?.name ?? name, parents: [parent], mimeType: binaryMime,
      properties: { neuronDriveSha256: digest, ...(previous && { neuronDriveBase: previous.tag }) },
    }, bytes);
    this.items.set(path, item);
    return true;
  }

  private async createFolder(path: string): Promise<void> {
    if (this.folders.has(path)) return;
    if (this.items.has(path)) throw new Error('A Google Drive file already uses the folder name.');
    const { name, parent } = this.destination(path);
    const item = await this.create({ id: await this.newId(), name, parents: [parent], mimeType: driveFolderMime });
    this.folders.set(path, [item.id]);
  }

  private async create(meta: CreateItem, bytes?: Uint8Array): Promise<DriveItem> {
    const params = `supportsAllDrives=true&fields=${encodeURIComponent(metadataFields)}`;
    let reply: Reply;
    try {
      reply = bytes ? await this.upload(meta, bytes, params) : await this.request(`${this.base}?${params}`, 'POST', Buffer.from(JSON.stringify(meta)), { 'Content-Type': 'application/json' });
    } catch (error) {
      const found = await this.request(this.itemUrl(meta.id, { fields: metadataFields }), 'GET');
      if (found.status === 404) throw error;
      reply = found;
    }
    // A retry may have found a closed upload session or an already-created ID.
    if (reply.status < 200 || reply.status >= 300) {
      const found = await this.request(this.itemUrl(meta.id, { fields: metadataFields }), 'GET');
      if (found.status !== 404) reply = found;
    }
    this.ok(reply);
    const raw = this.json(reply);
    const item = driveItem(raw, meta.parents[0]);
    if (item.id !== meta.id || item.name !== meta.name || item.mime !== meta.mimeType || raw.trashed ||
        !Array.isArray(raw.parents) || !raw.parents.includes(item.parent) ||
        (bytes && (item.digest !== meta.properties?.neuronDriveSha256 ||
          raw.properties?.neuronDriveSha256 !== item.digest || item.base !== meta.properties?.neuronDriveBase))) {
      throw new Error('Google Drive could not verify the new file revision.');
    }
    return item;
  }

  private async upload(meta: CreateItem, bytes: Uint8Array, params: string): Promise<Reply> {
    const path = '/upload/drive/v3/files';
    if (bytes.length <= multipartMax) {
      const boundary = `neuron_${randomUUID()}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${binaryMime}\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return this.request(`${this.origin}${path}?uploadType=multipart&${params}`, 'POST', body, { 'Content-Type': `multipart/related; boundary=${boundary}` });
    }
    const start = await this.request(`${this.origin}${path}?uploadType=resumable&${params}`, 'POST', Buffer.from(JSON.stringify(meta)),
      { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': binaryMime, 'X-Upload-Content-Length': String(bytes.length) });
    if (start.status === 409) return start;
    this.ok(start);
    if (typeof start.headers.location !== 'string') throw new Error('Invalid Google Drive upload session.');
    const session = new URL(start.headers.location);
    if (session.origin !== this.origin || session.pathname !== path || !session.searchParams.get('upload_id')) throw new Error('Invalid Google Drive upload session.');
    return this.request(session.href, 'PUT', bytes, { 'Content-Type': binaryMime });
  }
}

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { multipart } from './fake-drive.mjs';

const root = 'WorkspaceFolder';
const folderMime = 'application/vnd.google-apps.folder';
const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function startFakePlainDrive({ pageSize = 2, token = 'access', driveId } = {}) {
  const files = new Map(), reserved = new Set(), sessions = new Map(), requests = [];
  let serial = 0;
  const fake = {
    root, files, requests, reverse: false, canAdd: true, drops: 0, beforeCreate: null, onDownload: null, wrongChecksum: false,
    add(name, data, parent = root, mimeType = 'application/octet-stream') {
      const id = `external-${++serial}`;
      files.set(id, { id, name, parents: [parent], mimeType, version: '1', data: Buffer.from(data) });
      return id;
    },
    edit(id, data) {
      const item = files.get(id);
      item.data = Buffer.from(data);
      item.version = String(Number(item.version) + 1);
    },
  };
  const metadata = ({ data, ...item }) => ({
    ...item, ...(item.mimeType === folderMime ? {} : { headRevisionId: `revision-${item.version}`, sha256Checksum: checksum(data) }),
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, fake.origin);
    const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const type = url.searchParams.get('uploadType');
    const path = url.pathname;
    requests.push({ method: req.method, path, type });
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
    if (req.method === 'GET') {
      if (path === '/drive/v3/files/generateIds') {
        const id = `reserved-${++serial}`;
        reserved.add(id);
        return json(200, { ids: [id] });
      }
      if (path === '/drive/v3/files') {
        const parent = /^'([\w-]+)' in parents and trashed = false$/.exec(url.searchParams.get('q') ?? '')?.[1];
        if (!parent) return json(400, {});
        if (driveId && (url.searchParams.get('driveId') !== driveId || url.searchParams.get('corpora') !== 'drive')) return json(400, {});
        const children = [...files.values()].filter(item => item.parents.includes(parent));
        if (fake.reverse) children.reverse();
        const start = Number(url.searchParams.get('pageToken') ?? 0);
        const end = start + pageSize;
        return json(200, { files: children.slice(start, end).map(metadata), ...(end < children.length ? { nextPageToken: String(end) } : {}) });
      }
      const id = path.split('/').at(-1);
      if (id === root) return json(200, { id, mimeType: folderMime, driveId, capabilities: { canAddChildren: fake.canAdd } });
      const file = files.get(id);
      if (!file) return json(404, {});
      if (url.searchParams.get('alt') === 'media') {
        const data = file.data;
        fake.onDownload?.(file.id);
        return res.end(data);
      }
      return json(200, metadata(file));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const finish = async (meta, data) => {
      if (!reserved.has(meta.id)) return json(400, {});
      if (fake.beforeCreate) await fake.beforeCreate(meta);
      if (files.has(meta.id)) return json(409, {});
      const item = { ...meta, version: '1', data };
      files.set(item.id, item);
      if (fake.drops > 0) { fake.drops--; res.destroy(); return; }
      const result = metadata(item);
      if (fake.wrongChecksum) result.sha256Checksum = '0'.repeat(64);
      return json(200, result);
    };
    if (req.method === 'POST' && path === '/drive/v3/files') return finish(JSON.parse(body), Buffer.alloc(0));
    if (path === '/upload/drive/v3/files' && req.method === 'POST') {
      if (type === 'multipart') {
        const parts = multipart(body, req.headers['content-type']);
        return parts ? finish(JSON.parse(parts[0]), parts[1]) : json(400, {});
      }
      if (type === 'resumable') {
        const meta = JSON.parse(body);
        if (files.has(meta.id)) return json(409, {});
        sessions.set(meta.id, meta);
        return res.writeHead(200, { Location: `${fake.origin}${path}?upload_id=${meta.id}` }).end();
      }
    }
    if (path === '/upload/drive/v3/files' && req.method === 'PUT') {
      const meta = sessions.get(url.searchParams.get('upload_id'));
      return meta ? finish(meta, body) : json(404, {});
    }
    return json(405, {});
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  fake.origin = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  return fake;
}

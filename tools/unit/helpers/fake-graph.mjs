// In-process Microsoft Graph (App Folder) for the sync tests, on fake-drive.mjs:
// path-addressed content PUT (conflictBehavior=fail -> 409 nameAlreadyExists) and
// GET (302 to an unauthenticated download URL, as Graph does), createUploadSession
// with ranged PUTs, folder POST, children listing paged by `pageSize` with
// @odata.nextLink, DELETE. Extra faults: 'bad-url' (a session with an invalid
// upload URL), 'race' (another writer creates the item right after the session opens).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startFakeDrive } from './fake-drive.mjs';

const BASE = '/v1.0/me/drive/special/approot';

export async function startFakeGraph({ pageSize = 2 } = {}) {
  const ids = new Map(), sessions = new Map();
  let nextSession = 1;
  const idOf = (dir) => { for (const [id, d] of ids) if (d === dir) return id; ids.set(ids.size + 1, dir); return ids.size; };
  const fake = await startFakeDrive(async ({ req, res, url, body, reply, fake }) => {
    const kind = fake.fault(reply, `${req.method} ${url.pathname} ${req.headers['content-range'] ?? ''}`);
    if (kind === true) return;
    const parts = url.pathname.split('/').map(decodeURIComponent);
    if (parts[1] === 'dl') { // /dl/<drive>/<name...>
      const dir = ids.get(Number(parts[2])), file = fake.file(dir, parts.slice(3).join('/'));
      try { fake.download(res, fs.readFileSync(file), kind); } catch { reply(404); }
      return;
    }
    if (parts[1] === 'session') { // /session/<id>
      const session = sessions.get(url.pathname);
      if (!session || req.method !== 'PUT') return reply(404, { error: { code: 'itemNotFound' } });
      const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] ?? '') ?? [];
      if (Number(start) !== session.received || Number(end) - Number(start) + 1 !== body.length) return reply(416, { error: { code: 'invalidRange' } });
      session.chunks.push(body); session.received += body.length;
      if (session.received < Number(total)) return reply(202, { nextExpectedRanges: [`${session.received}-`] });
      sessions.delete(url.pathname);
      if (!fake.create(session.file, Buffer.concat(session.chunks), session.dir)) return reply(409, { error: { code: 'nameAlreadyExists' } });
      if (kind === 'drop') return res.socket.destroy();
      return reply(201, { name: path.basename(session.file), file: {} });
    }
    if (!url.pathname.startsWith(BASE)) return reply(404);
    const dir = fake.auth(req, reply);
    if (!dir) return;
    const rest = url.pathname.slice(BASE.length);
    const m = /^(?::\/(.+?):)?(\/children|\/content|\/createUploadSession)?$/.exec(rest);
    if (!m) return reply(400);
    const name = m[1] ?? '', action = m[2] ?? '';
    const target = name ? fake.file(dir, name) : dir;
    if (action === '/children' && req.method === 'GET') {
      const entries = fake.entries(target);
      if (!entries) return reply(404, { error: { code: 'itemNotFound' } });
      const from = Number(url.searchParams.get('$skiptoken') ?? 0), page = entries.slice(from, from + pageSize);
      const value = page.map((e) => e.isDirectory() ? { name: e.name, folder: { childCount: 0 } } : { name: e.name, file: {}, size: fs.statSync(path.join(target, e.name)).size });
      return reply(200, { value, ...(from + pageSize < entries.length ? { '@odata.nextLink': `${fake.origin}${url.pathname}?$skiptoken=${from + pageSize}` } : {}) });
    }
    if (action === '/children' && req.method === 'POST') {
      const item = JSON.parse(body.toString());
      const folder = fake.file(target, item.name);
      if (fs.existsSync(folder)) return reply(409, { error: { code: 'nameAlreadyExists' } });
      fs.mkdirSync(folder, { recursive: true });
      return reply(201, { name: item.name, folder: {} });
    }
    if (action === '/content' && req.method === 'GET') {
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) return reply(404, { error: { code: 'itemNotFound' } });
      if (kind) fake.faults.unshift(kind); // the download itself takes a 'truncate'
      return reply(302, '', { location: `${fake.origin}/dl/${idOf(dir)}/${name.split('/').map(encodeURIComponent).join('/')}` });
    }
    if (action === '/content' && req.method === 'PUT') {
      if (url.searchParams.get('@microsoft.graph.conflictBehavior') !== 'fail') return reply(400, 'conflictBehavior=fail expected');
      if (!fake.create(target, body, dir)) return reply(409, { error: { code: 'nameAlreadyExists' } });
      return kind === 'drop' ? res.socket.destroy() : reply(201, { name, file: {} });
    }
    if (action === '/createUploadSession' && req.method === 'POST') {
      if (JSON.parse(body.toString()).item?.['@microsoft.graph.conflictBehavior'] !== 'fail') return reply(400, 'conflictBehavior=fail expected');
      if (fs.existsSync(target)) return reply(409, { error: { code: 'nameAlreadyExists' } });
      if (kind === 'bad-url') return reply(200, { uploadUrl: 'invalid-token-secret' });
      const id = `/session/${nextSession++}`;
      sessions.set(id, { file: target, dir, chunks: [], received: 0 });
      if (kind === 'race') fake.create(target, Buffer.from('other writer'), dir);
      return reply(200, { uploadUrl: `${fake.origin}${id}` });
    }
    if (!action && req.method === 'DELETE') {
      if (!fs.existsSync(target)) return reply(404, { error: { code: 'itemNotFound' } });
      fs.rmSync(target, { recursive: true }); return reply(204);
    }
    return reply(405);
  });
  /** Serve `dir` to `token`; returns the store location. */
  fake.store = (token, dir) => { fake.drive(token, dir); return { kind: 'graph', apiOrigin: fake.origin }; };
  return fake;
}

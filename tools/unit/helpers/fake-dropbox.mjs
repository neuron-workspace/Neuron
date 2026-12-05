// In-process Dropbox (App folder) for the sync tests, on fake-drive.mjs: files/upload
// (mode add, autorename false, strict_conflict -> 409 path/conflict), files/download
// (409 path/not_found), list_folder (recursive, paged by `pageSize` with a cursor)
// and list_folder/continue, delete_v2. Both API and content hosts are this server.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startFakeDrive } from './fake-drive.mjs';

const notFound = (prefix) => ({ error_summary: `${prefix}/not_found/..`, error: { '.tag': 'path', path: { '.tag': 'not_found' } } });

export async function startFakeDropbox({ pageSize = 2 } = {}) {
  const cursors = new Map();
  let nextCursor = 1;
  const fake = await startFakeDrive(async ({ req, res, url, body, reply, fake }) => {
    const kind = fake.fault(reply, `${req.method} ${url.pathname}`);
    if (kind === true) return;
    if (req.method !== 'POST' || !url.pathname.startsWith('/2/files/')) return reply(404);
    const dir = fake.auth(req, reply);
    if (!dir) return;
    const op = url.pathname.slice('/2/files/'.length);
    const content = op === 'upload' || op === 'download';
    const arg = JSON.parse((content ? req.headers['dropbox-api-arg'] : body.toString()) || '{}');
    const name = typeof arg.path === 'string' ? arg.path.replace(/^\//, '').toLowerCase() : '';
    if (op === 'upload') {
      if (arg.mode !== 'add' || arg.autorename !== false || arg.strict_conflict !== true) return reply(400, 'add mode, no autorename, strict conflicts expected');
      const created = fake.create(fake.file(dir, name), body, dir);
      if (created && kind === 'drop') return res.socket.destroy();
      return created ? reply(200, { name: path.basename(name), path_lower: `/${name}` })
        : reply(409, { error_summary: 'path/conflict/file/..', error: { '.tag': 'path', reason: { '.tag': 'conflict', conflict: { '.tag': 'file' } } } });
    }
    if (op === 'download') {
      let bytes;
      try { bytes = fs.readFileSync(fake.file(dir, name)); } catch { return reply(409, notFound('path')); }
      return fake.download(res, bytes, kind);
    }
    if (op === 'list_folder' || op === 'list_folder/continue') {
      let state;
      if (op === 'list_folder') {
        const top = name ? fake.file(dir, name) : dir;
        if (!fake.entries(top)) return reply(409, notFound('path'));
        const all = [];
        const walk = (d, rel) => { for (const e of fake.entries(d)) { const n = `${rel}/${e.name.toLowerCase()}`; all.push({ '.tag': e.isDirectory() ? 'folder' : 'file', name: e.name, path_lower: n, path_display: n }); if (e.isDirectory() && arg.recursive) walk(path.join(d, e.name), n); } };
        walk(top, name ? `/${name}` : '');
        state = { all, from: 0 };
      } else {
        state = cursors.get(arg.cursor);
        if (!state) return reply(409, { error_summary: 'reset/..' });
        cursors.delete(arg.cursor);
      }
      const entries = state.all.slice(state.from, state.from + pageSize), hasMore = state.from + pageSize < state.all.length;
      const cursor = `cursor-${nextCursor++}`;
      if (hasMore) cursors.set(cursor, { all: state.all, from: state.from + pageSize });
      return reply(200, { entries, cursor, has_more: hasMore });
    }
    if (op === 'delete_v2') {
      const file = fake.file(dir, name);
      if (!fs.existsSync(file)) return reply(409, notFound('path_lookup'));
      fs.rmSync(file, { recursive: true }); return reply(200, { metadata: { path_lower: `/${name}` } });
    }
    return reply(400, 'unknown endpoint');
  });
  /** Serve `dir` to `token`; returns the store location. */
  fake.store = (token, dir) => { fake.drive(token, dir); return { kind: 'dropbox', apiOrigin: fake.origin, contentOrigin: fake.origin }; };
  return fake;
}

// Shared base of the fake OneDrive, Dropbox and Google Drive servers. Each drive is a
// directory chosen by the bearer token, so tests tamper with plain fs calls as with
// a FolderStore or the fake S3. `expired` tokens get 401. `faults` is a queue taken
// one per request: '429' (Retry-After: `retryAfter`), '500', '401', 'truncate'
// (the next object download is cut short), 'drop' (a write is stored, then the
// connection is cut before the answer), plus provider-specific kinds.
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

const TEMP = '.fake-drive-';

export async function startFakeDrive(handle) {
  const drives = new Map(), faults = [], requests = [], expired = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks), url = new URL(req.url, 'http://fake');
    requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization, range: req.headers['content-range'] });
    const reply = (status, data = '', headers = {}) => {
      const text = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
      res.writeHead(status, { 'content-length': Buffer.byteLength(text), ...headers }); res.end(text);
    };
    try { await handle({ req, res, url, body, reply, fake }); }
    catch { if (!res.headersSent) reply(500, 'Internal error'); else res.destroy(); }
  });
  const fake = {
    drives, faults, requests, expired, TEMP,
    origin: '', retryAfter: '2',
    /** The drive directory for a request's bearer token, or null after answering 401. */
    auth(req, reply) {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (expired.has(token) || !drives.has(token)) { reply(401, { error: { code: 'InvalidAuthenticationToken' }, error_summary: 'expired_access_token/' }); return null; }
      return drives.get(token);
    },
    /** A queued fault answered here (true), or the kind to apply later, or null. A `{ kind, match }` entry waits for a matching `where`. */
    fault(reply, where = '') {
      const i = faults.findIndex((f) => typeof f === 'string' || f.match.test(where));
      const kind = i < 0 ? null : typeof faults[i] === 'string' ? faults[i] : faults[i].kind;
      if (i >= 0) faults.splice(i, 1);
      if (kind === '429') { reply(429, '', { 'retry-after': fake.retryAfter }); return true; }
      if (kind === '500' || kind === '401') { reply(Number(kind)); return true; }
      return kind;
    },
    file(dir, name) {
      const parts = name.split('/');
      if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error('bad path');
      return path.join(dir, ...parts);
    },
    /** Fail-if-exists creation: write a temp file, then hard-link it into place. */
    create(file, bytes, dir) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = path.join(dir, `${TEMP}${randomBytes(8).toString('hex')}`);
      fs.writeFileSync(temp, bytes);
      try { fs.linkSync(temp, file); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } finally { fs.rmSync(temp, { force: true }); }
    },
    entries(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(TEMP)).sort((a, b) => a.name < b.name ? -1 : 1); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; } },
    /** Send an object's bytes; a queued 'truncate' cuts the body short. */
    download(res, bytes, kind) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      if (kind === 'truncate') { res.write(bytes.subarray(0, Math.floor(bytes.length / 2))); setTimeout(() => res.socket?.destroy(), 20); return; }
      res.end(bytes);
    },
    /** Serve `dir` to requests carrying `token`. */
    drive(token, dir) { fs.mkdirSync(dir, { recursive: true }); drives.set(token, path.resolve(dir)); },
    reset() { faults.length = 0; requests.length = 0; expired.clear(); },
    async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
  };
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.origin = `http://127.0.0.1:${server.address().port}`;
  return fake;
}

// Google Drive v3 (drive.file) on the same base. A token's directory holds the oldest
// `Neuron Sync` folder's files, laid out by object name (the oldest copy of each name
// on disk); ids, createdTime and appProperties live in memory per directory, and other
// copies and folders keep their bytes in memory. Files written or removed on disk are
// picked up by the next request. `hold(n)`: creates answer once n have landed; `tie`:
// new copies share the last createdTime. Upload fault 'race': another device's copy
// lands first. Unknown `q` clauses, a missing `fields` or bad metadata get 400.
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const S = "'((?:[^'\\\\]|\\\\.)*)'";
const FOLDER_Q = /^name = 'Neuron Sync' and mimeType = 'application\/vnd\.google-apps\.folder' and trashed = false$/;
const FILE_Q = new RegExp(`^${S} in parents(?: and name = ${S})? and trashed = false(?: and appProperties has \\{ key='top' and value=${S} \\})?$`);
const unquote = (s) => s?.replace(/\\(.)/g, '$1');
const older = (a, b) => a.ms - b.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function multipart(body, type) {
  const boundary = /boundary=([^;\s]+)/.exec(type ?? '')?.[1];
  if (!boundary || body.indexOf(`--${boundary}\r\n`) !== 0) return null;
  const delim = Buffer.from(`\r\n--${boundary}`), parts = [];
  for (let pos = boundary.length + 4; ;) {
    const end = body.indexOf(delim, pos), head = body.indexOf('\r\n\r\n', pos);
    if (end < 0 || head < 0 || head > end) return null;
    parts.push(body.subarray(head + 4, end));
    pos = end + delim.length;
    if (body.subarray(pos, pos + 2).toString() === '--') return parts;
    pos += 2;
  }
}

export async function startFakeGoogleDrive({ pageSize = 2 } = {}) {
  const accounts = new Map(), pages = new Map();
  let clock = Date.UTC(2026, 10, 1), serial = 1, held = null;
  const newId = () => randomBytes(21).toString('base64url');
  const stamp = () => { if (!fake.tie) clock = Math.max(clock + 1, Date.now()); return clock; };
  const account = (dir) => { if (!accounts.has(dir)) accounts.set(dir, { dir, folders: [], files: new Map(), disk: null, sessions: new Map() }); return accounts.get(dir); };
  const walk = (dir, rel = '') => (fake.entries(dir) ?? []).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]);
  const at = (acc, name) => fake.file(acc.dir, name);
  const bytesOf = (acc, f) => f.bytes ?? fs.readFileSync(at(acc, f.name));
  const copies = (acc, parent, name) => [...acc.files.values()].filter((f) => f.parent === parent && f.name === name).sort(older);
  const toDisk = (acc, f, bytes) => { fs.mkdirSync(path.dirname(at(acc, f.name)), { recursive: true }); fs.writeFileSync(at(acc, f.name), bytes); f.bytes = null; };
  /** The oldest copy left in memory goes to disk once the disk copy is gone. */
  const promote = (acc, name) => { const next = copies(acc, acc.disk, name).find((f) => f.bytes); if (next) toDisk(acc, next, next.bytes); };
  const add = (acc, f, bytes) => {
    acc.files.set(f.id, f);
    if (f.parent === acc.disk && !copies(acc, acc.disk, f.name).some((c) => c !== f && !c.bytes)) toDisk(acc, f, bytes); else f.bytes = Buffer.from(bytes);
  };
  /** Line the records up with the disk: the oldest folder is the one on disk. */
  const sync = (acc) => {
    if (!acc.folders.length && walk(acc.dir).length) acc.folders.push({ id: newId(), name: 'Neuron Sync', ms: Date.UTC(2026, 0, 1), appProperties: {} });
    const primary = [...acc.folders].sort(older)[0]?.id ?? null;
    if (acc.disk !== primary) {
      for (const f of acc.files.values()) if (f.parent === acc.disk && !f.bytes) { f.bytes = fs.readFileSync(at(acc, f.name)); fs.rmSync(at(acc, f.name)); }
      acc.disk = primary;
      for (const name of new Set([...acc.files.values()].filter((f) => f.parent === primary).map((f) => f.name))) promote(acc, name);
    }
    if (!primary) return;
    for (const f of [...acc.files.values()]) if (f.parent === primary && !f.bytes && !fs.existsSync(at(acc, f.name))) { acc.files.delete(f.id); promote(acc, f.name); }
    const known = new Set([...acc.files.values()].filter((f) => f.parent === primary && !f.bytes).map((f) => f.name));
    for (const name of walk(acc.dir)) {
      if (!known.has(name)) { const id = newId(); acc.files.set(id, { id, name, parent: primary, ms: stamp(), appProperties: { top: name.split('/')[0] }, bytes: null }); }
    }
  };
  const meta = (acc, f) => ({ id: f.id, name: f.name, createdTime: new Date(f.ms).toISOString(), appProperties: f.appProperties,
    ...(f.parent ? { size: String(f.bytes ? f.bytes.length : fs.statSync(at(acc, f.name)).size) } : { mimeType: FOLDER_MIME }) });
  /** A create has landed: answer now, or once `hold(n)` creates have. */
  const landed = async () => {
    if (!held) return;
    held.count++;
    if (held.count >= held.n) { const h = held; held = null; for (const go of h.waiters) go(); return; }
    await new Promise((go) => held.waiters.push(go));
  };
  const validFile = (acc, m) => m && typeof m.name === 'string' && Array.isArray(m.parents) && m.parents.length === 1
    && acc.folders.some((f) => f.id === m.parents[0]) && m.appProperties?.top === m.name.split('/')[0];

  const fake = await startFakeDrive(async ({ req, res, url, body, reply, fake }) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const where = `${req.method} ${url.pathname}${url.search} ${token}`;
    let kind = fake.fault(reply, where);
    if (kind === true) return;
    const dir = fake.auth(req, reply);
    if (!dir) return;
    const acc = account(dir); sync(acc);
    const p = url.searchParams, fileId = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    /** Store a new file or folder (after a 'race' copy, if queued), then answer. */
    const create = async (f, bytes) => {
      if (kind === 'race') {
        add(acc, { id: newId(), name: f.name, parent: f.parent, ms: stamp(), appProperties: { top: f.name.split('/')[0], operation: 'other-device' } }, Buffer.from('other'));
        kind = fake.fault(reply, where); if (kind === true) return null;
      }
      f.id = newId(); f.ms = stamp();
      if (f.parent) add(acc, f, bytes); else { acc.folders.push(f); sync(acc); }
      if (kind === 'drop') { res.socket.destroy(); return null; }
      await landed();
      return reply(200, { id: f.id });
    };
    if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
      const q = p.get('q') ?? '', fields = p.get('fields') ?? '';
      if (!/^nextPageToken,files\(.*\)$/.test(fields)) return reply(400, 'fields= expected');
      let state;
      if (p.get('pageToken')) { state = pages.get(p.get('pageToken')); pages.delete(p.get('pageToken')); if (!state) return reply(400, 'bad pageToken'); }
      else {
        const m = FILE_Q.exec(q);
        if (!FOLDER_Q.test(q) && !m) return reply(400, `unsupported q: ${q}`);
        const all = FOLDER_Q.test(q) ? acc.folders
          : [...acc.files.values()].filter((f) => f.parent === unquote(m[1]) && (m[2] === undefined || f.name === unquote(m[2])) && (m[3] === undefined || f.appProperties?.top === unquote(m[3])));
        state = { all: all.map((f) => meta(acc, f)).sort((a, b) => a.id < b.id ? -1 : 1), from: 0 };
      }
      const size = Math.min(Number(p.get('pageSize')) || 100, pageSize), files = state.all.slice(state.from, state.from + size);
      let nextPageToken;
      if (state.from + size < state.all.length) { nextPageToken = `page-${serial++}`; pages.set(nextPageToken, { all: state.all, from: state.from + size }); }
      return reply(200, { files, ...(nextPageToken ? { nextPageToken } : {}) });
    }
    if (req.method === 'POST' && url.pathname === '/drive/v3/files') {
      const m = JSON.parse(body.toString() || '{}');
      if (!p.get('fields') || m.name !== 'Neuron Sync' || m.mimeType !== FOLDER_MIME) return reply(400, 'folder metadata expected');
      return create({ name: m.name, parent: null, appProperties: m.appProperties ?? {} });
    }
    if (url.pathname === '/upload/drive/v3/files') {
      if (!p.get('fields') && req.method === 'POST') return reply(400, 'fields= expected');
      if (req.method === 'POST' && p.get('uploadType') === 'multipart') {
        const parts = multipart(body, req.headers['content-type']);
        const m = parts?.length === 2 ? JSON.parse(parts[0].toString()) : null;
        if (!validFile(acc, m)) return reply(400, 'bad multipart upload');
        return create({ name: m.name, parent: m.parents[0], appProperties: m.appProperties }, Buffer.from(parts[1]));
      }
      if (req.method === 'POST' && p.get('uploadType') === 'resumable') {
        const m = JSON.parse(body.toString() || '{}'), length = Number(req.headers['x-upload-content-length']);
        if (!validFile(acc, m) || !Number.isSafeInteger(length)) return reply(400, 'bad resumable upload');
        const sid = newId(); acc.sessions.set(sid, { m, length, done: null });
        return reply(200, '', { location: `${fake.origin}/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}` });
      }
      const session = req.method === 'PUT' ? acc.sessions.get(p.get('upload_id')) : null;
      if (!session) return reply(404, { error: { code: 404, message: 'No such upload session' } });
      if (session.done) return reply(200, { id: session.done });
      if (body.length !== session.length) return reply(400, 'length mismatch');
      const f = { name: session.m.name, parent: session.m.parents[0], appProperties: session.m.appProperties };
      const out = await create(f, body);
      session.done = f.id;
      return out;
    }
    if (fileId && req.method === 'GET' && p.get('alt') === 'media') {
      const f = acc.files.get(fileId);
      return f ? fake.download(res, bytesOf(acc, f), kind) : reply(404, { error: { code: 404 } });
    }
    if (fileId && req.method === 'DELETE') {
      const f = acc.files.get(fileId), folder = acc.folders.findIndex((x) => x.id === fileId);
      if (f) { acc.files.delete(fileId); if (!f.bytes) { fs.rmSync(at(acc, f.name), { force: true }); promote(acc, f.name); } return reply(204); }
      if (folder < 0) return reply(404, { error: { code: 404 } });
      if ([...acc.files.values()].some((x) => x.parent === fileId)) return reply(400, 'folder not empty');
      acc.folders.splice(folder, 1); sync(acc); return reply(204);
    }
    return reply(400, 'unknown endpoint');
  });
  fake.tie = false;
  /** Creates (files and folders) answer only once `n` of them have landed. */
  fake.hold = (n) => { held = { n, count: 0, waiters: [] }; };
  /** Every copy named `name` in the folder on disk, oldest first: { id, ms, operation, bytes }. */
  fake.copies = (dir, name) => { const acc = account(path.resolve(dir)); sync(acc); return copies(acc, acc.disk, name).map((f) => ({ id: f.id, ms: f.ms, operation: f.appProperties?.operation, bytes: bytesOf(acc, f) })); };
  fake.folders = (dir) => account(path.resolve(dir)).folders.slice().sort(older).map((f) => f.id);
  /** Add a `Neuron Sync` folder made at `ms` (as another device would). */
  fake.seedFolder = (dir, ms, id = newId()) => { const acc = account(path.resolve(dir)); acc.folders.push({ id, name: 'Neuron Sync', ms, appProperties: {} }); sync(acc); return id; };
  const reset = fake.reset;
  fake.reset = () => { reset(); held = null; fake.tie = false; };
  /** Serve `dir` to `token`; returns the store location. */
  fake.store = (token, dir) => { fake.drive(token, dir); return { kind: 'drive', apiOrigin: fake.origin }; };
  return fake;
}

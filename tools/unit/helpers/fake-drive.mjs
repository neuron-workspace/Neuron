// Shared base of the fake OneDrive (Graph) and Dropbox servers. Each drive is a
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
    try { await handle({ req, res, url, body, reply, fake }); } catch (e) { if (!res.headersSent) reply(500, String(e)); }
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

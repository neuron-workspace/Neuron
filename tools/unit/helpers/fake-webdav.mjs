import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';

/** `tlsOptions` ({ cert, key } PEM): serve https instead of loopback http. */
export async function startFakeWebDav(tlsOptions) {
  const files = new Map(), dirs = new Set(['/dav/']);
  const fake = { ignoreIfNoneMatch: false, ignoreIfMatch: false, ignoreOverwrite: false, hostileXml: '', foreignHref: false, requests: [] };
  const handler = async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks), path = new URL(req.url, 'http://localhost').pathname;
    fake.requests.push({ method: req.method, path, headers: req.headers });
    const reply = (status, data = '', headers = {}) => { res.writeHead(status, headers); res.end(data); };
    const entry = files.get(path);
    if (req.method === 'GET') return entry ? reply(200, entry.bytes, { ETag: entry.etag }) : reply(404);
    if (req.method === 'PUT') {
      if ((!fake.ignoreIfNoneMatch && req.headers['if-none-match'] === '*' && entry) || (!fake.ignoreIfMatch && req.headers['if-match'] && req.headers['if-match'] !== entry?.etag)) return reply(412);
      files.set(path, { bytes: body, etag: `"${crypto.randomUUID()}"` }); return reply(entry ? 204 : 201);
    }
    if (req.method === 'MOVE') {
      const dest = new URL(req.headers.destination).pathname;
      if (!entry) return reply(404);
      if (!fake.ignoreOverwrite && req.headers.overwrite === 'F' && files.has(dest)) return reply(412);
      files.set(dest, entry); files.delete(path); return reply(201);
    }
    if (req.method === 'DELETE') { const existed = files.delete(path) || dirs.delete(path.endsWith('/') ? path : path + '/'); return reply(existed ? 204 : 404); }
    if (req.method === 'MKCOL') { dirs.add(path.endsWith('/') ? path : path + '/'); return reply(201); }
    if (req.method === 'PROPFIND') {
      if (req.headers.depth !== '1') return reply(403);
      if (fake.hostileXml) return reply(207, fake.hostileXml);
      const dir = path.endsWith('/') ? path : path + '/';
      if (!dirs.has(dir)) return reply(404);
      const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
      const paths = [dir, ...[...dirs, ...files.keys()].filter(p => p !== dir && p.startsWith(dir) && !p.slice(dir.length).replace(/\/$/, '').includes('/'))];
      const rows = paths.map(p => `<d:response><d:href>${escape(fake.foreignHref ? '/outside' : p)}</d:href><d:propstat><d:prop><d:getetag>${escape(files.get(p)?.etag ?? '')}</d:getetag><d:resourcetype>${dirs.has(p) ? '<d:collection/>' : ''}</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('');
      return reply(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${rows}</d:multistatus>`);
    }
    reply(405);
  };
  const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  fake.url = `${tlsOptions ? 'https' : 'http'}://127.0.0.1:${server.address().port}/dav/`;
  fake.close = () => new Promise((resolve, reject) => { server.closeAllConnections?.(); server.close(e => e ? reject(e) : resolve()); });
  return fake;
}


// The HTTP API. Order per request: proxy check, rate limit, signed-header checks,
// then the body (streamed and hashed), then the signature, then the action.
// Errors carry a one-word reason and never a stack, token, signature or body.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { createAuth } from './auth.mjs';
import { createObjects, LimitError } from './objects.mjs';
import { validName, validPrefix } from './names.mjs';
import { checkTransport, DEFAULTS } from './options.mjs';

export const LIMITS = { enrollBytes: 1024, maxUrl: 512, pageSize: 1000, eventsMs: 25_000, maxWaiters: 512, maxUploads: 32, windowMs: 60_000, maxClients: 10_000 };
const REASONS = { 400: 'bad-request', 401: 'unauthorized', 403: 'forbidden', 404: 'not-found', 405: 'method', 409: 'exists', 411: 'length-required', 413: 'too-large', 414: 'url-too-long', 429: 'rate', 500: 'server', 503: 'busy' };
const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const plainAddress = (a) => String(a ?? '').toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');

function send(req, res, status, value) {
  const body = JSON.stringify(value ?? (status < 300 ? {} : { error: REASONS[status] ?? 'error' }));
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (!req.complete) headers.connection = 'close'; // an unread body is not drained
  res.writeHead(status, headers);
  res.end(body);
}

async function readSmall(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new LimitError('size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Start a server. Resolves once it listens; `close()` stops it. Options as parsed by options.mjs. */
export async function startServer(input) {
  const o = { ...DEFAULTS, ...LIMITS, appendOnly: false, ...input };
  checkTransport(o);
  const log = o.log ?? ((line) => console.log(line));
  const auth = createAuth({ dataDir: o.dataDir, allowedDevices: o.allowedDevices });
  const objects = createObjects({ objectsDir: o.peerObjectsDir ?? o.objectsDir ?? path.join(o.dataDir, 'objects'), maxObjectBytes: o.maxObjectBytes, quotaBytes: o.quotaBytes, quotaObjects: o.quotaObjects, shared: !!o.allowedDevices });
  const waiters = new Set(), rates = new Map();
  let windowStart = 0, uploads = 0;

  const clientOf = (req) => {
    if (o.behindProxy === undefined) return plainAddress(req.socket.remoteAddress);
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
    return isIP(forwarded) ? plainAddress(forwarded) : plainAddress(req.socket.remoteAddress);
  };
  const limited = (req) => {
    const t = Date.now();
    if (t - windowStart >= o.windowMs) { rates.clear(); windowStart = t; }
    const key = clientOf(req);
    if (!rates.has(key) && rates.size >= o.maxClients) return true;
    const n = (rates.get(key) ?? 0) + 1;
    rates.set(key, n);
    return n > o.rate;
  };

  async function put(req, res, ctx, url) {
    const name = url.slice(3);
    const length = req.headers['content-length'];
    if (req.headers['transfer-encoding'] || typeof length !== 'string' || !/^\d{1,15}$/.test(length)) return send(req, res, 411);
    if (Number(length) > o.maxObjectBytes) return send(req, res, 413);
    let received;
    uploads++;
    try { received = await objects.receive(req); }
    catch (e) { if (e instanceof LimitError) return send(req, res, 413); throw e; }
    finally { uploads--; }
    const verdict = auth.check(ctx, 'PUT', url, received.digest);
    if (verdict !== 'ok') { objects.discard(received); return send(req, res, verdict === 'busy' ? 503 : 401); }
    // A peer's admission check (peer.mjs): a forgery must not take a write-once name.
    let admitted = true;
    if (o.accept) { try { admitted = await o.accept(name, () => fs.readFileSync(received.temp)) === true; } catch { admitted = false; } }
    if (!admitted) { objects.discard(received); return send(req, res, 403); }
    const result = objects.commit(received, name);
    if (result === 'created' && name.startsWith('log/')) for (const wake of [...waiters]) wake();
    return send(req, res, result === 'created' ? 201 : result === 'exists' ? 409 : 413);
  }

  function getObject(req, res, name) {
    const opened = objects.open(name);
    if (!opened) return send(req, res, 404);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': opened.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    if (!opened.size) { fs.closeSync(opened.fd); return res.end(); }
    const stream = fs.createReadStream(null, { fd: opened.fd, start: 0, end: opened.size - 1, autoClose: true });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function events(req, res, after) {
    const collect = () => objects.list('log/', after, o.pageSize);
    const first = collect();
    if (first.names.length) return send(req, res, 200, first);
    if (waiters.size >= o.maxWaiters) return send(req, res, 503);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true; clearTimeout(timer); waiters.delete(finish);
      if (!res.destroyed) send(req, res, 200, collect());
    };
    const timer = setTimeout(finish, o.eventsMs);
    waiters.add(finish);
    res.on('close', () => { done = true; clearTimeout(timer); waiters.delete(finish); });
  }

  /** `?prefix=&after=` with nothing else and nothing twice; null when malformed. */
  function query(url, allowed) {
    const q = url.indexOf('?');
    const params = new URLSearchParams(q < 0 ? '' : url.slice(q + 1));
    const keys = [...params.keys()];
    if (keys.some((k) => !allowed.includes(k)) || new Set(keys).size !== keys.length) return null;
    return Object.fromEntries(allowed.map((k) => [k, params.get(k) ?? '']));
  }

  async function handle(req, res) {
    if (o.behindProxy !== undefined && plainAddress(req.socket.remoteAddress) !== plainAddress(o.behindProxy)) return req.socket.destroy();
    if (limited(req)) return send(req, res, 429);
    const url = req.url ?? '';
    if (url.length > o.maxUrl) return send(req, res, 414);
    if (url === '/enroll') {
      if (o.allowedDevices) return send(req, res, 403);
      if (req.method !== 'POST') return send(req, res, 405);
      const result = auth.enroll(await readSmall(req, o.enrollBytes));
      return send(req, res, result === 'ok' ? 201 : result === 'exists' ? 409 : 403);
    }
    // A refused upload within the cap is read to its end first, or the client sees a reset, not the reason.
    const length = req.headers['content-length'];
    const drainable = req.method === 'PUT' && !req.headers['transfer-encoding'] && /^\d{1,15}$/.test(length ?? '') && Number(length) <= o.maxObjectBytes;
    const refuse = async (status) => { if (drainable) for await (const _ of req); return send(req, res, status); };
    const ctx = auth.precheck(req.headers);
    if (!ctx) return refuse(401);
    // A peer listener is on the LAN: an unknown device's body is never written to disk.
    if (o.allowedDevices && !ctx.known) return refuse(401);
    if (req.method === 'PUT') {
      if (!url.startsWith('/o/') || !validName(url.slice(3))) return refuse(400);
      if (o.allowedDevices && url.slice(3).startsWith('mailbox/')) return refuse(403);
      if (drainable && uploads >= o.maxUploads) return send(req, res, 503);
      return put(req, res, ctx, url);
    }
    const body = await readSmall(req, 0);
    const verdict = auth.check(ctx, req.method, url, digestOf(body));
    if (verdict !== 'ok') return send(req, res, verdict === 'busy' ? 503 : 401);
    const pathname = url.split('?')[0];
    if (pathname === '/health') return req.method === 'GET' && url === '/health' ? send(req, res, 200, { ok: true }) : send(req, res, 405);
    if (pathname === '/list' || pathname === '/events') {
      if (req.method !== 'GET') return send(req, res, 405);
      const q = query(url, pathname === '/list' ? ['prefix', 'after'] : ['after']);
      if (!q || (q.after && !validName(q.after)) || (pathname === '/list' && !validPrefix(q.prefix))) return send(req, res, 400);
      if (o.allowedDevices && q.prefix?.startsWith('mailbox/')) return send(req, res, 403);
      if (pathname === '/list' && o.allowedDevices && q.prefix === '') {
        const names = []; let after = q.after;
        do {
          const page = objects.list('', after, o.pageSize);
          names.push(...page.names.filter((name) => !name.startsWith('mailbox/')));
          after = page.next;
        } while (after && names.length <= o.pageSize);
        const result = names.slice(0, o.pageSize);
        return send(req, res, 200, { names: result, next: names.length > result.length || after ? result.at(-1) : null });
      }
      return pathname === '/list' ? send(req, res, 200, objects.list(q.prefix, q.after, o.pageSize)) : events(req, res, q.after);
    }
    if (!url.startsWith('/o/')) return send(req, res, 404);
    const name = url.slice(3);
    if (!validName(name)) return send(req, res, 400);
    if (o.allowedDevices && name.startsWith('mailbox/')) return send(req, res, 403);
    if (req.method === 'GET') return getObject(req, res, name);
    if (req.method !== 'DELETE') return send(req, res, 405);
    if (o.appendOnly || !name.startsWith('mailbox/')) return send(req, res, 403);
    objects.remove(name);
    return send(req, res, 204);
  }

  const handler = (req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof LimitError) { if (!res.headersSent) return send(req, res, 413); }
      else log(`neuron-server: request failed (${typeof e?.code === 'string' ? e.code : 'error'})`);
      if (!res.headersSent && !res.destroyed) send(req, res, 500); else res.destroy();
    });
  };
  const pem = (v) => (Buffer.isBuffer(v) || String(v).includes('-----BEGIN') ? v : fs.readFileSync(v)); // PEM text, or a file
  const tls = o.cert ? { cert: pem(o.cert), key: pem(o.key), minVersion: 'TLSv1.2' } : null;
  const server = tls ? https.createServer({ ...tls, maxHeaderSize: 16384 }, handler) : http.createServer({ maxHeaderSize: 16384 }, handler);
  server.headersTimeout = 15_000; server.requestTimeout = 300_000; server.keepAliveTimeout = 5_000; server.maxHeadersCount = 40;
  server.on('clientError', (_e, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); else socket.destroy();
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(o.port, o.host, () => { server.off('error', reject); resolve(); }); });
  const { port } = server.address();
  const shown = o.host.includes(':') ? `[${o.host}]` : o.host;
  return {
    server, port, objects,
    origin: `${tls ? 'https' : 'http'}://${shown}:${port}`,
    async close() {
      for (const wake of [...waiters]) wake();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// In-process S3 for the sync tests: path-style PUT (If-None-Match: *), GET, DELETE,
// ListObjectsV2 (paged, start-after). Each bucket is a directory and each object a
// file at its key, so tests tamper with plain fs calls as with a FolderStore. No name
// filtering (the store must do it); the signature is not checked, the key id is.
// fault(kind, count, {method, key}): status500, slowDown (503), truncate (GET: half the
// body, then cut), timeout (never answer), dropResponse (PUT: store, then cut).
// flags.denyDelete: AccessDenied on DELETE (append-only key); flags.ignoreIfNoneMatch.
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const xmlHeaders = { 'content-type': 'application/xml; charset=utf-8', 'x-content-type-options': 'nosniff' };
const TEMP = '.fake-s3-';

export async function startFakeS3({ accessKeyId = 'AKIAFAKETEST', pageSize = 2, tls } = {}) {
  const buckets = new Map();
  const faults = [];
  const flags = { denyDelete: false, ignoreIfNoneMatch: false };
  const log = [];
  const hanging = new Set();

  const errorBody = (code, message) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xml(code)}</Code><Message>${xml(message)}</Message></Error>`;
  const fail = (res, status, code, message = code, extra = {}) => {
    const body = errorBody(code, message);
    res.writeHead(status, { ...xmlHeaders, 'content-length': Buffer.byteLength(body), ...extra });
    res.end(body);
  };

  function walk(dir, rel = '') {
    const out = [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return out; throw e; }
    for (const entry of entries) {
      if (entry.name.startsWith(TEMP)) continue;
      const key = rel + entry.name;
      if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), `${key}/`));
      else if (entry.isFile()) out.push(key);
    }
    return out;
  }

  function takeFault(method, key) {
    for (const f of faults) {
      if (f.count > 0 && (!f.method || f.method === method) && (!f.key || (typeof f.key === 'string' ? key.startsWith(f.key) : f.key.test(key)))) {
        f.count--; return f.kind;
      }
    }
    return null;
  }

  const server = tls ? https.createServer(tls) : http.createServer();
  server.on('request', (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { handle(req, res, Buffer.concat(chunks)); }
      catch { if (!res.headersSent) fail(res, 500, 'InternalError', 'Internal error'); else res.destroy(); }
    });
  });

  function handle(req, res, body) {
    const url = new URL(req.url, 'http://fake');
    const [, bucketName, ...rest] = url.pathname.split('/');
    const key = rest.map(decodeURIComponent).join('/');
    const entry = { method: req.method, key, status: 0, headers: req.headers };
    log.push(entry);
    const answer = (status) => { entry.status = status; };
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${accessKeyId}/`)) { answer(403); return fail(res, 403, 'InvalidAccessKeyId', 'Unknown access key'); }
    const dir = buckets.get(bucketName);
    if (!dir) { answer(404); return fail(res, 404, 'NoSuchBucket', 'No such bucket'); }
    const kind = takeFault(req.method, key);
    if (kind === 'status500') { answer(500); return fail(res, 500, 'InternalError', 'Injected'); }
    if (kind === 'slowDown') { answer(503); return fail(res, 503, 'SlowDown', 'Reduce your request rate'); }
    if (kind === 'timeout') { answer(-1); hanging.add(res); return; }
    const file = key ? path.join(dir, ...key.split('/')) : null;
    if (file && (key.split('/').some((p) => p === '' || p === '.' || p === '..') || !file.startsWith(dir + path.sep))) { answer(400); return fail(res, 400, 'InvalidArgument', 'Bad key'); }

    if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const after = url.searchParams.get('start-after') ?? '';
      const token = url.searchParams.get('continuation-token');
      const max = Math.min(Number(url.searchParams.get('max-keys') ?? 1000), pageSize);
      const from = token ? Buffer.from(token, 'base64url').toString() : after;
      const all = walk(dir).filter((k) => k.startsWith(prefix) && k > from).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const page = all.slice(0, max), truncated = all.length > max;
      const next = truncated ? Buffer.from(page.at(-1)).toString('base64url') : null;
      const out = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xml(bucketName)}</Name><Prefix>${xml(prefix)}</Prefix>`
        + `<KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>`
        + (next ? `<NextContinuationToken>${xml(next)}</NextContinuationToken>` : '')
        + (token ? `<ContinuationToken>${xml(token)}</ContinuationToken>` : '')
        + (after ? `<StartAfter>${xml(after)}</StartAfter>` : '')
        + page.map((k) => `<Contents><Key>${xml(k)}</Key><Size>${xml(fs.statSync(path.join(dir, ...k.split('/'))).size)}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')
        + '</ListBucketResult>';
      answer(200);
      res.writeHead(200, { ...xmlHeaders, 'content-length': Buffer.byteLength(out) });
      return res.end(out);
    }
    if (!file) { answer(400); return fail(res, 400, 'InvalidRequest', 'Unsupported'); }

    if (req.method === 'PUT') {
      if (req.headers['content-encoding']?.includes('aws-chunked')) { answer(400); return fail(res, 400, 'InvalidRequest', 'aws-chunked is not expected'); }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = path.join(dir, `${TEMP}${randomBytes(8).toString('hex')}`);
      fs.writeFileSync(temp, body);
      try {
        if (req.headers['if-none-match'] === '*' && !flags.ignoreIfNoneMatch) {
          try { fs.linkSync(temp, file); }
          catch (e) { if (e.code === 'EEXIST') { answer(412); return fail(res, 412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold'); } throw e; }
        } else {
          fs.copyFileSync(temp, file);
        }
      } finally { fs.rmSync(temp, { force: true }); }
      if (kind === 'dropResponse') { answer(-2); return req.socket.destroy(); }
      answer(200);
      res.writeHead(200, { etag: `"${randomBytes(16).toString('hex')}"`, 'content-length': 0 });
      return res.end();
    }
    if (req.method === 'GET') {
      let bytes;
      try { bytes = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EISDIR') { answer(404); return fail(res, 404, 'NoSuchKey', 'The specified key does not exist.'); } throw e; }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, etag: '"x"' });
      if (kind === 'truncate') { answer(-3); res.write(bytes.subarray(0, Math.floor(bytes.length / 2))); setTimeout(() => req.socket.destroy(), 20); return; }
      answer(200);
      return res.end(bytes);
    }
    if (req.method === 'DELETE') {
      if (flags.denyDelete) { answer(403); return fail(res, 403, 'AccessDenied', 'Access Denied'); }
      fs.rmSync(file, { force: true });
      answer(204);
      res.writeHead(204); return res.end();
    }
    answer(405);
    return fail(res, 405, 'MethodNotAllowed', 'Method not allowed');
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
  return {
    endpoint,
    credentials: { accessKeyId, secretAccessKey: 'fake-secret-key-for-tests-only' },
    flags,
    log,
    /** Serve `dir` as `bucket`; returns the store config. */
    bucket(name, dir) {
      fs.mkdirSync(dir, { recursive: true });
      buckets.set(name, path.resolve(dir));
      return { kind: 's3', endpoint, region: 'us-east-1', bucket: name };
    },
    fault(kind, count = 1, match = {}) { faults.push({ kind, count, ...match }); },
    reset() { faults.length = 0; flags.denyDelete = false; flags.ignoreIfNoneMatch = false; log.length = 0; },
    async close() {
      for (const res of hanging) res.socket?.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

import * as http from 'node:http';
import * as https from 'node:https';
import { randomUUID } from 'node:crypto';
import { parseEndpoint, pinnedAgents, NETWORK_DEFAULTS, PIN_MISMATCH, type NetworkOptions } from './sync-network';
import { SyncError } from './types';
import { parseWebDavCredentials } from './webdav-setup';

const XML_LIMIT = 1024 * 1024;
const DAV = 'DAV:';
interface Element { name: string; ns: string; children: Element[]; text: string }
export interface DavEntry { path: string; etag: string | null; collection: boolean }

function invalid(): never { throw new Error('Invalid WebDAV multistatus response'); }
function unescapeXml(value: string): string {
  return value.replace(/&([^;&]*);|&/g, (_all, entity: string | undefined) => {
    const known: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (entity && Object.hasOwn(known, entity)) return known[entity];
    if (entity && /^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) {
      const n = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) && n !== 0xfffe && n !== 0xffff)) return String.fromCodePoint(n);
    }
    return invalid();
  });
}

/** Parse only well-formed XML; declarations and external/custom entities are never processed. */
export function parseMultistatus(bytes: Uint8Array, base: URL, requestUrl: URL = base): DavEntry[] {
  if (bytes.length > XML_LIMIT) invalid();
  let xml: string;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''); } catch { return invalid(); }
  if (/<!|<\?(?!xml\s)/i.test(xml) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml)) invalid();
  xml = xml.replace(/^<\?xml\s+[^?]*\?>/, '');
  const stack: Array<{ el: Element; qname: string; namespaces: Record<string, string> }> = [];
  let root: Element | undefined, pos = 0;
  const name = '[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?';
  const tag = new RegExp(`^<(/?)(${name})([\\s\\S]*?)(/?)>$`);
  const attr = new RegExp(`\\s+(${name})\\s*=\\s*(["'])([^<]*?)\\2`, 'gy');
  while (pos < xml.length) {
    if (xml[pos] !== '<') {
      const end = xml.indexOf('<', pos); const value = unescapeXml(xml.slice(pos, end < 0 ? xml.length : end));
      if (stack.length) stack[stack.length - 1].el.text += value; else if (value.trim()) invalid();
      pos = end < 0 ? xml.length : end; continue;
    }
    const end = xml.indexOf('>', pos); if (end < 0) invalid();
    const match = tag.exec(xml.slice(pos, end + 1)); if (!match) invalid();
    const [, closing, qname, tail, self] = match;
    if (closing) {
      if (tail.trim() || self || !stack.length || stack.pop()!.qname !== qname) invalid();
    } else {
      if (stack.length >= 32) invalid();
      const namespaces: Record<string, string> = { ...(stack.at(-1)?.namespaces ?? {}), xml: 'http://www.w3.org/XML/1998/namespace' }; // nosemgrep: sync-http-url -- XML namespace name, never fetched
      const attrs = new Set<string>(); let offset = 0; attr.lastIndex = 0;
      while (offset < tail.length) {
        if (!tail.slice(offset).trim()) break;
        attr.lastIndex = offset; const a = attr.exec(tail); if (!a || attrs.has(a[1])) invalid();
        attrs.add(a[1]); const value = unescapeXml(a[3]);
        if (a[1] === 'xmlns') namespaces[''] = value;
        else if (a[1].startsWith('xmlns:')) namespaces[a[1].slice(6)] = value;
        offset = attr.lastIndex;
      }
      const parts = qname.split(':'); const prefix = parts.length === 2 ? parts[0] : '';
      if (prefix && (!Object.hasOwn(namespaces, prefix) || !namespaces[prefix])) invalid();
      const el: Element = { name: parts.at(-1)!, ns: namespaces[prefix] ?? '', children: [], text: '' };
      if (stack.length) stack.at(-1)!.el.children.push(el); else { if (root) invalid(); root = el; }
      if (!self) stack.push({ el, qname, namespaces });
    }
    pos = end + 1;
  }
  if (stack.length || !root || root.ns !== DAV || root.name !== 'multistatus') invalid();
  const children = (el: Element, n: string) => el.children.filter(c => c.ns === DAV && c.name === n);
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const entries: DavEntry[] = [];
  for (const response of children(root, 'response')) {
    const hrefs = children(response, 'href'); if (hrefs.length !== 1 || hrefs[0].children.length || !hrefs[0].text.trim()) invalid();
    let url: URL; try { url = new URL(hrefs[0].text.trim(), requestUrl); } catch { return invalid(); }
    if (url.origin !== base.origin || url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) invalid();
    let path: string, baseDecoded: string;
    try { path = decodeURIComponent(url.pathname); baseDecoded = decodeURIComponent(basePath); } catch { return invalid(); }
    if (path.includes('\\') || path.includes('\0') || !(path === baseDecoded.slice(0, -1) || path.startsWith(baseDecoded))) invalid();
    const propstats = children(response, 'propstat').filter(p => children(p, 'status').some(s => /^HTTP\/\d(?:\.\d)? 2\d\d(?:\s|$)/.test(s.text.trim())));
    if (!propstats.length) invalid();
    const props = propstats.flatMap(p => children(p, 'prop'));
    const etags = props.flatMap(p => children(p, 'getetag')); if (etags.length > 1) invalid();
    entries.push({ path: path.slice(baseDecoded.length).replace(/\/$/, ''), etag: etags[0]?.text.trim() || null, collection: props.some(p => children(p, 'resourcetype').some(t => children(t, 'collection').length > 0)) });
  }
  return entries;
}

/** The confirmed certificate or pin failed validation. The scheduler stops. */
export class WebDavCertificateChanged extends Error {
  readonly hardStop = true;
  constructor() {
    super('The WebDAV server’s certificate changed or could no longer be verified, so sync stopped and nothing was sent to it. If your server administrator replaced the certificate, turn off sync for this workspace and set up WebDAV again. Otherwise someone may be intercepting the connection.');
    this.name = 'WebDavCertificateChanged';
  }
}

const UNTRUSTED = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID']);
function plainTlsError(error: unknown, pinned: boolean): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === PIN_MISMATCH) return new WebDavCertificateChanged();
  if (typeof code === 'string' && UNTRUSTED.has(code)) return pinned ? new WebDavCertificateChanged() : new Error(`This computer does not trust the WebDAV server’s certificate (${code}). For a self-signed server, set up WebDAV again in Settings and confirm its fingerprint.`);
  return error;
}

export class WebDavClient {
  private base: URL;
  private agents: ReturnType<typeof pinnedAgents>;
  private authorization: string;
  private readonly pinned: boolean;
  /** A confirmed certificate anchors trust and its SPKI pin identifies the server. */
  constructor(endpoint: string, username: string, password: string, options: NetworkOptions = {}) {
    let url: URL; try { url = new URL(endpoint); } catch { throw new Error('Invalid WebDAV URL'); }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw new Error('WebDAV requires an https URL; plain http is allowed only to 127.0.0.1.');
    if (url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) throw new Error('Invalid WebDAV URL');
    if (options.spkiPin !== undefined && url.protocol !== 'https:') throw new Error('A certificate pin needs an HTTPS URL.');
    if (options.spkiPin !== undefined && !options.certificatePem) throw new Error('A confirmed PEM certificate is required.');
    const origin = parseEndpoint(url.origin);
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    this.base = url; this.agents = pinnedAgents(origin, options);
    this.pinned = options.certificatePem !== undefined;
    parseWebDavCredentials({ username, password });
    this.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  private url(path: string): URL {
    if (path.startsWith('/') || path.includes('\\') || path.split('/').some(p => p === '.' || p === '..' || !p) && path !== '') throw new Error('Invalid WebDAV path');
    return new URL(path.split('/').map(encodeURIComponent).join('/'), this.base);
  }
  private request(path: string, method: string, body?: Uint8Array, headers: Record<string, string> = {}, limit = 65536): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    const url = this.url(path), agent = this.agents, secure = url.protocol === 'https:';
    return new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(url, { method, agent: secure ? agent.httpsAgent : agent.httpAgent, signal: AbortSignal.timeout(NETWORK_DEFAULTS.attemptMs), headers: { Authorization: this.authorization, 'Content-Length': String(body?.length ?? 0), ...headers } }, res => {
        const chunks: Buffer[] = []; let size = 0;
        const bodyLimit = (res.statusCode ?? 0) >= 400 ? 65536 : limit;
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > bodyLimit) res.destroy(new SyncError('size', 'WebDAV response exceeds its size limit')); else chunks.push(chunk); });
        res.on('error', reject); res.on('end', () => { if (!res.complete) reject(new Error('Incomplete WebDAV response')); else resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
      });
      req.setTimeout(agent.idleMs, () => req.destroy(new Error('WebDAV request timed out')));
      req.on('socket', socket => {
        if (!socket.connecting) return;
        const timer = setTimeout(() => req.destroy(new Error('WebDAV connection timed out')), agent.connectMs);
        socket.once(secure ? 'secureConnect' : 'connect', () => clearTimeout(timer)); socket.once('close', () => clearTimeout(timer));
      });
      req.on('error', error => reject(plainTlsError(error, this.pinned))); req.end(body);
    });
  }
  async get(path: string, maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid read limit');
    const r = await this.request(path, 'GET', undefined, {}, maxBytes); if (r.status === 404) return null; this.ok(r.status); return { bytes: r.body, etag: typeof r.headers.etag === 'string' ? r.headers.etag : null };
  }
  async put(path: string, bytes: Uint8Array, condition: { ifMatch: string } | { ifNoneMatch: '*' }) {
    if ('ifMatch' in condition && !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(condition.ifMatch)) throw new Error('A strong WebDAV ETag is required');
    if (!('ifMatch' in condition) && condition.ifNoneMatch !== '*') throw new Error('Invalid WebDAV condition');
    const headers: Record<string, string> = 'ifMatch' in condition ? { 'If-Match': condition.ifMatch } : { 'If-None-Match': condition.ifNoneMatch };
    const r = await this.request(path, 'PUT', bytes, headers); if (r.status === 412) return false; this.ok(r.status); return true;
  }
  async putViaMove(path: string, bytes: Uint8Array, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.url(path);
    const parts = path.split('/'); parts.pop(); const temp = [...parts, `.neuron-${randomUUID()}.tmp`].join('/');
    const created = await this.put(temp, bytes, { ifNoneMatch: '*' }); if (!created) throw new Error('WebDAV temporary name already exists');
    try { signal?.throwIfAborted(); const r = await this.request(temp, 'MOVE', undefined, { Destination: this.url(path).href, Overwrite: 'F' }); if (r.status === 412) return false; this.ok(r.status); return true; }
    finally { await this.delete(temp).catch(() => {}); }
  }
  async mkcol(path: string) { const r = await this.request(path, 'MKCOL'); this.ok(r.status); }
  async delete(path: string) { const r = await this.request(path, 'DELETE'); if (r.status !== 404) this.ok(r.status); }
  async propfind(path: string) {
    const r = await this.request(path, 'PROPFIND', Buffer.from('<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:resourcetype/></d:prop></d:propfind>'), { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, XML_LIMIT);
    if (r.status !== 207) throw new Error(`WebDAV request failed (HTTP ${r.status})`);
    return parseMultistatus(r.body, this.base, this.url(path));
  }
  private ok(status: number) { if (status < 200 || status >= 300) throw new Error(`WebDAV request failed (HTTP ${status})`); }
}


/** The plain mirror needs both create-if-absent and conditional replacement. */
export async function probeWebDav(client: WebDavClient, signal?: AbortSignal): Promise<void> {
  const name = `.neuron-probe-${randomUUID()}.tmp`;
  const moveName = `.neuron-probe-${randomUUID()}.tmp`;
  let created = false, moved = false;
  const first = Buffer.from('neuron probe one'), second = Buffer.from('neuron probe two');
  const put = (bytes: Uint8Array, condition: Parameters<WebDavClient['put']>[2]) => {
    signal?.throwIfAborted();
    return client.put(name, bytes, condition);
  };
  try {
    if (!await put(first, { ifNoneMatch: '*' })) throw new Error('WebDAV probe could not create its test file.');
    created = true;
    if (await put(second, { ifNoneMatch: '*' })) throw new Error('WebDAV server ignored conditional create; sync is refused.');
    const original = await client.get(name, 128);
    if (!original || !original.bytes.equals(first) || !original.etag || !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(original.etag)) throw new Error('WebDAV server must provide strong ETags.');
    if (await put(second, { ifMatch: '"neuron-probe-stale"' })) throw new Error('WebDAV server ignored conditional replacement; sync is refused.');
    if (!await put(second, { ifMatch: original.etag })) throw new Error('WebDAV conditional replacement failed.');
    if (!await client.putViaMove(moveName, first, signal)) throw new Error('WebDAV MOVE create failed.');
    moved = true;
    if (await client.putViaMove(moveName, second, signal)) throw new Error('WebDAV server ignored MOVE Overwrite: F; sync is refused.');
    if (await client.putViaMove(name, first, signal)) throw new Error('WebDAV server ignored MOVE Overwrite: F; sync is refused.');
    const final = await client.get(name, 128);
    if (!final || !final.bytes.equals(second)) throw new Error('WebDAV server changed the probe file unexpectedly.');
  } finally {
    if (created) await client.delete(name).catch(() => {});
    if (moved) await client.delete(moveName).catch(() => {});
  }
}

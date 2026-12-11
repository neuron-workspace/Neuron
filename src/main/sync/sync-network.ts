// Network rules for remote sync stores (design §9 Phase 2). Runs in the sync
// utility process only (D41). TLS only, except plain http to a loopback address
// (tests, a local gateway). The host name is resolved once and that answer is
// pinned for every later connection, so a DNS change mid-session cannot move
// the traffic elsewhere. An optional SPKI pin narrows TLS further for
// self-hosted stores. Deadlines and bounded retries with backoff wrap each call.
import { createHash, X509Certificate } from 'node:crypto';
import { promises as dns } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import * as tls from 'node:tls';
import { SyncError } from './types';

export const NETWORK_DEFAULTS = {
  connectMs: 10_000,
  /** Socket idle time. */
  idleMs: 30_000,
  /** Whole attempt, response body included: a slow trickle cannot hold a pass forever. */
  attemptMs: 120_000,
  attempts: 4,
  backoffMs: 250,
  backoffMaxMs: 8_000,
} as const;

export const HTTPS_ONLY = 'Sync stores must use https. Plain http is allowed only for this computer (localhost).';

/** 127.0.0.0/8 and ::1, also as IPv4-mapped IPv6. Anything unparsable is not loopback. */
export function isLoopbackAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return ip.split('.')[0] === '127';
  if (family !== 6) return false;
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
  const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  return !!mapped && isLoopbackAddress(mapped[1]);
}

/** The store endpoint: an origin only (no credentials, path, query or fragment). */
export function parseEndpoint(endpoint: string): URL {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new SyncError('workspace', 'The S3 endpoint is not a valid URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SyncError('workspace', HTTPS_ONLY);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new SyncError('workspace', 'The S3 endpoint must be a plain origin such as https://s3.example.com.');
  }
  return url;
}

/** SHA-256 of the certificate's SubjectPublicKeyInfo, base64 (the HPKP / curl `--pinnedpubkey` form). */
export function spkiPin(cert: { raw?: Buffer } | Buffer): string {
  const raw = Buffer.isBuffer(cert) ? cert : cert.raw;
  if (!raw) throw new SyncError('workspace', 'The server sent no certificate.');
  const spki = new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('base64');
}

/** The `code` of the error a pin mismatch raises, so callers can treat it as a hard stop. */
export const PIN_MISMATCH = 'ERR_SPKI_PIN_MISMATCH';

export function checkSpkiPin(cert: { raw?: Buffer }, pin: string): Error | undefined {
  try { return spkiPin(cert) === pin ? undefined : Object.assign(new Error('The server certificate does not match the pinned key.'), { code: PIN_MISMATCH }); }
  catch (e) { return e instanceof Error ? e : new Error(String(e)); }
}

export interface NetworkOptions {
  /** base64 SHA-256 of the server's SPKI. Checked after normal certificate validation. */
  spkiPin?: string;
  /** Trust the pinned key instead of the certificate chain (explicitly confirmed by the user). */
  trustPinnedKey?: boolean;
  connectMs?: number;
  idleMs?: number;
  /** Test seam: replaces the system resolver. */
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface PinnedAgents {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  connectMs: number;
  idleMs: number;
}

/**
 * Agents for one endpoint. The first connection resolves the host; every later
 * one reuses that address. http is refused unless the pinned address is loopback.
 */
export function pinnedAgents(endpoint: URL, options: NetworkOptions = {}): PinnedAgents {
  if (options.spkiPin !== undefined && !/^[A-Za-z0-9+/]{43}=$/.test(options.spkiPin)) throw new SyncError('workspace', 'The certificate pin must be a base64 SHA-256 hash.');
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  // Node skips `lookup` for an IP literal, so that case is decided here.
  if (endpoint.protocol === 'http:' && isIP(host) && !isLoopbackAddress(host)) throw new SyncError('workspace', HTTPS_ONLY);
  const resolve = options.resolve ?? ((h: string) => dns.lookup(h, { all: true, verbatim: true }));
  let pinned: Promise<{ address: string; family: number }> | null = null;
  const pin = () => pinned ??= (async () => {
    const answers = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
    const first = answers[0];
    if (!first) throw new SyncError('workspace', 'The S3 endpoint did not resolve to an address.');
    return first;
  })();
  const lookupFor = (loopbackOnly: boolean): LookupFunction => (_hostname, lookupOptions, callback) => {
    pin().then((a) => {
      if (loopbackOnly && !isLoopbackAddress(a.address)) { callback(new SyncError('workspace', HTTPS_ONLY) as unknown as NodeJS.ErrnoException, '', 0); return; }
      if (lookupOptions.all) (callback as unknown as (e: null, all: Array<{ address: string; family: number }>) => void)(null, [a]);
      else callback(null, a.address, a.family);
    }, (error: Error) => {
      pinned = null; // a failed lookup (offline) is retried on the next connection
      callback(error as NodeJS.ErrnoException, '', 0);
    });
  };
  const lookup = lookupFor(false);
  const spki = options.spkiPin;
  const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 4,
    lookup,
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
    checkServerIdentity: (hostname, cert) => tls.checkServerIdentity(hostname, cert) ?? (spki ? checkSpkiPin(cert, spki) : undefined),
  });
  // A self-signed server the user confirmed: the pin replaces the chain, as for a LAN peer.
  // The pin is checked before the socket reaches a request; no session resumption skips it.
  if (options.trustPinnedKey) {
    if (!spki) throw new SyncError('workspace', 'A confirmed certificate pin is required.');
    (httpsAgent as unknown as { createConnection: unknown }).createConnection = (opts: tls.ConnectionOptions, done: (error: Error | null, socket?: tls.TLSSocket) => void) => {
      const socket = tls.connect({ ...opts, lookup, rejectUnauthorized: false, minVersion: 'TLSv1.2', session: undefined }); // nosemgrep: bypass-tls-verification -- user-confirmed SPKI pin is checked on secureConnect before the socket is used
      const timer = setTimeout(() => socket.destroy(new Error('The server did not answer in time.')), options.connectMs ?? NETWORK_DEFAULTS.connectMs);
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        const error = checkSpkiPin(socket.getPeerCertificate(true), spki);
        if (error) { socket.destroy(error); done(error); } else done(null, socket);
      });
      socket.once('error', error => { clearTimeout(timer); done(error); });
      return undefined;
    };
  }
  // Plain http only ever connects to a loopback answer, whatever the endpoint says.
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4, lookup: lookupFor(true) });
  return { httpAgent, httpsAgent, connectMs: options.connectMs ?? NETWORK_DEFAULTS.connectMs, idleMs: options.idleMs ?? NETWORK_DEFAULTS.idleMs };
}

/**
 * Before setup: the server key's pin, and whether the certificate is publicly trusted for
 * this host name (chain and name both check out). Only a TLS handshake: no HTTP request, no
 * credentials. Nothing here grants trust; a later connection enforces the pin the user confirms.
 */
export function discoverSpki(endpoint: URL, options: Pick<NetworkOptions, 'connectMs'> = {}): Promise<{ pin: string; trusted: boolean }> {
  if (endpoint.protocol !== 'https:') return Promise.reject(new SyncError('workspace', HTTPS_ONLY));
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: Number(endpoint.port) || 443, servername: isIP(host) ? undefined : host, rejectUnauthorized: false, minVersion: 'TLSv1.2' }); // nosemgrep: bypass-tls-verification -- handshake only to read the fingerprint; no request or credentials are sent
    const timer = setTimeout(() => socket.destroy(new Error('The server did not answer in time.')), options.connectMs ?? NETWORK_DEFAULTS.connectMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      try {
        const cert = socket.getPeerCertificate(true);
        resolve({ pin: spkiPin(cert), trusted: socket.authorized && !tls.checkServerIdentity(host, cert) });
      } catch (error) { reject(error); }
      socket.destroy();
    });
    socket.once('error', error => { clearTimeout(timer); reject(new Error(`Could not reach the server: ${error.message}`)); });
  });
}

/**
 * A LAN peer (P4a). Its certificate is self-signed, so the SPKI pin from pairing is the
 * only trust: chain checks are off (Node then skips checkServerIdentity), and the pin is
 * checked on the handshake before the socket reaches the request, so nothing signed is
 * written to an unpinned peer. No session cache: a resumed session would skip the check.
 */
export function peerAgents(pin: string, options: Pick<NetworkOptions, 'connectMs' | 'idleMs'> = {}): PinnedAgents {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(pin)) throw new SyncError('workspace', 'The certificate pin must be a base64 SHA-256 hash.');
  const connectMs = options.connectMs ?? NETWORK_DEFAULTS.connectMs;
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4, maxCachedSessions: 0 });
  type Done = (error: Error | null, socket?: tls.TLSSocket) => void;
  (httpsAgent as unknown as { createConnection: unknown }).createConnection = (opts: tls.ConnectionOptions, done: Done) => {
    const socket = tls.connect({ ...opts, rejectUnauthorized: false, minVersion: 'TLSv1.2', session: undefined }); // nosemgrep: bypass-tls-verification -- paired peer's SPKI pin is checked on secureConnect before the socket is used
    const timer = setTimeout(() => socket.destroy(new Error('Could not connect to the peer in time.')), connectMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      const error = checkSpkiPin(socket.getPeerCertificate(true), pin);
      if (error) { socket.destroy(error); done(error); } else done(null, socket);
    });
    socket.once('error', (error) => { clearTimeout(timer); done(error); }); // the agent ignores a second answer
    return undefined;
  };
  const httpAgent = new http.Agent();
  (httpAgent as unknown as { createConnection: unknown }).createConnection = () => { throw new SyncError('workspace', HTTPS_ONLY); };
  return { httpAgent, httpsAgent, connectMs, idleMs: options.idleMs ?? NETWORK_DEFAULTS.idleMs };
}

export interface RetryOptions {
  attempts?: number;
  backoffMs?: number;
  backoffMaxMs?: number;
  attemptMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Exponential backoff with full jitter, capped. */
export function backoff(attempt: number, options: RetryOptions = {}): number {
  const base = options.backoffMs ?? NETWORK_DEFAULTS.backoffMs, cap = options.backoffMaxMs ?? NETWORK_DEFAULTS.backoffMaxMs;
  return Math.floor(Math.random() * Math.min(cap, base * 2 ** (attempt - 1))); // nosemgrep: sync-insecure-random -- retry jitter, not a secret
}

/**
 * Run `task` with a deadline per attempt and at most `attempts` tries. `classify`
 * says whether a failure is worth another try; anything else is rethrown at once.
 */
export async function withRetries<T>(
  task: (signal: AbortSignal, attempt: number) => Promise<T>,
  classify: (error: unknown) => boolean,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? NETWORK_DEFAULTS.attempts);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    const signal = AbortSignal.timeout(options.attemptMs ?? NETWORK_DEFAULTS.attemptMs);
    try {
      return await task(signal, attempt);
    } catch (error) {
      if (attempt >= attempts || !classify(error)) throw error;
      await sleep(backoff(attempt, options));
    }
  }
}

// ObjectStore for a self-hosted Neuron Server (server/). Each request is signed
// with the device's Ed25519 identity key over "method\npath\nbody-sha256\ntime\nnonce";
// the key stays in this process and only the signature goes on the wire. Network
// rules are sync-network.ts's: TLS except loopback, DNS pinned, optional SPKI pin,
// deadlines, bounded retries. A retry is re-signed with a fresh nonce.
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { parseEndpoint, pinnedAgents, withRetries, type NetworkOptions, type PinnedAgents, type RetryOptions } from './sync-network';
import { checkListPrefix, checkObjectName, SyncError, validObjectName, type ObjectStore } from './types';
import { sodium } from './sodium';
import type { DeviceKeys } from './keys';

export interface NeuronServerEndpoint { endpoint: string; spkiPin?: string }
export interface NeuronDeviceSigner { deviceId: string; sign(message: Uint8Array): Uint8Array }
export interface NeuronServerOptions extends NetworkOptions {
  retry?: RetryOptions;
  /** Connections made elsewhere (a LAN peer's pin-only TLS, sync-network.ts peerAgents). */
  agents?: PinnedAgents;
  /** A listing longer than this is refused: a hostile server could page forever. */
  maxListNames?: number;
}

export function deviceSigner(device: DeviceKeys): NeuronDeviceSigner {
  return { deviceId: device.deviceId, sign: (message) => sodium().crypto_sign_detached(message, device.signPrivateKey) };
}

const MESSAGES: Record<number, string> = {
  401: 'The Neuron server did not accept this device: it is not enrolled, or this computer\'s clock is more than 2 minutes off.',
  403: 'The Neuron server refused the request.',
  413: 'The Neuron server refused the object: it is over the size limit, or the workspace quota is full.',
  429: 'The Neuron server is rate limiting this computer.',
};
export class NeuronServerError extends Error {
  constructor(readonly status: number) { super(MESSAGES[status] ?? `The Neuron server answered HTTP ${status}.`); this.name = 'NeuronServerError'; }
}
const retryable = (error: unknown) => !(error instanceof SyncError)
  && (!(error instanceof NeuronServerError) || error.status >= 500 || error.status === 429 || error.status === 408);

interface Reply { status: number; bytes: Buffer; attempt: number }
type Send = (method: string, path: string, body: Uint8Array, maxBytes: number, signer: NeuronDeviceSigner | null) => Promise<Reply>;

/** One endpoint's pinned connections and a request function with deadlines and retries. */
function connect(config: NeuronServerEndpoint, options: NeuronServerOptions): Send {
  const endpoint = parseEndpoint(config.endpoint);
  const agents = options.agents ?? pinnedAgents(endpoint, { ...options, spkiPin: options.spkiPin ?? config.spkiPin });
  const secure = endpoint.protocol === 'https:';
  return (method, path, body, maxBytes, signer) => withRetries((signal, attempt) => new Promise<Reply>((resolve, reject) => {
    const headers: Record<string, string | number> = { 'content-length': body.length };
    if (signer) {
      const time = String(Date.now()), nonce = randomBytes(16).toString('hex');
      const digest = createHash('sha256').update(body).digest('hex');
      const signature = Buffer.from(signer.sign(Buffer.from(`${method}\n${path}\n${digest}\n${time}\n${nonce}`))).toString('hex');
      Object.assign(headers, { 'x-neuron-device': signer.deviceId, 'x-neuron-time': time, 'x-neuron-nonce': nonce, 'x-neuron-sig': signature });
    } else headers['content-type'] = 'application/json';
    const req = (secure ? https : http).request(new URL(path, endpoint), { method, signal, headers, agent: secure ? agents.httpsAgent : agents.httpAgent }, (res) => {
      res.on('error', reject);
      const status = res.statusCode ?? 500;
      const declared = Number(res.headers['content-length']);
      if (status === 200 && Number.isFinite(declared) && declared > maxBytes) { res.destroy(new SyncError('size', 'Sync object exceeds its size limit')); return; }
      const chunks: Buffer[] = []; let total = 0;
      const limit = status === 200 ? maxBytes : 4096; // error bodies are small and never data
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) { res.destroy(status === 200 ? new SyncError('size', 'Sync object exceeds its size limit') : new NeuronServerError(status)); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (status >= 500 || status === 429 || status === 408) reject(new NeuronServerError(status));
        else resolve({ status, bytes: Buffer.concat(chunks, total), attempt });
      });
    });
    req.setTimeout(agents.idleMs, () => req.destroy(new Error('The Neuron server did not answer in time.')));
    req.on('socket', (socket) => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => req.destroy(new Error('Could not connect to the Neuron server in time.')), agents.connectMs);
      socket.once('connect', () => clearTimeout(timer)); socket.once('secureConnect', () => clearTimeout(timer)); socket.once('close', () => clearTimeout(timer));
    });
    req.on('error', reject);
    req.end(body);
  }), retryable, options.retry);
}

/**
 * Enrol this device with a one-time token from `neuron-server.mjs token`.
 * 'already' when the device is enrolled (for example, a lost reply was retried).
 */
export async function enrollNeuronServer(config: NeuronServerEndpoint, token: string, device: { deviceId: string; signPublicKey: Uint8Array }, options: NeuronServerOptions = {}): Promise<'enrolled' | 'already'> {
  if (!/^[0-9a-f]{96}$/.test(token)) throw new SyncError('state', 'That is not a Neuron server enrolment token.');
  const body = Buffer.from(JSON.stringify({ token, deviceId: device.deviceId, publicKey: Buffer.from(device.signPublicKey).toString('hex') }));
  const reply = await connect(config, options)('POST', '/enroll', body, 4096, null);
  if (reply.status === 201) return 'enrolled';
  if (reply.status === 409) return 'already';
  if (reply.status === 403) throw new SyncError('state', 'The Neuron server refused the enrolment token: it is wrong, used or expired.');
  throw new NeuronServerError(reply.status);
}

const INVALID_LISTING = 'The Neuron server sent an invalid listing.';

/** One `/list` page: valid names under `prefix`, ascending after `after` and `last`, and a `next` that is the last name or null. */
export function parseListingPage(bytes: Uint8Array, prefix: string, after: string | undefined, last: string | undefined): { names: string[]; next: string | null } {
  let page: { names?: unknown; next?: unknown };
  try { page = JSON.parse(Buffer.from(bytes).toString('utf8')) as typeof page; } catch { throw new Error(INVALID_LISTING); }
  if (!page || typeof page !== 'object' || !Array.isArray(page.names)) throw new Error(INVALID_LISTING);
  const names: string[] = [];
  for (const name of page.names) {
    const previous = names.at(-1) ?? last;
    if (typeof name !== 'string' || !validObjectName(name) || !name.startsWith(prefix) || (after && name <= after) || (previous !== undefined && name <= previous)) throw new Error(INVALID_LISTING);
    names.push(name);
  }
  if (page.next === null || page.next === undefined) return { names, next: null };
  if (typeof page.next !== 'string' || !names.length || page.next !== names[names.length - 1]) throw new Error('The Neuron server sent invalid paging.');
  return { names, next: page.next };
}

export function createNeuronServerStore(config: NeuronServerEndpoint, signer: NeuronDeviceSigner, options: NeuronServerOptions = {}): ObjectStore {
  if (!/^[0-9a-f]{32}$/.test(signer.deviceId)) throw new SyncError('state', 'Invalid device identity');
  const send = connect(config, options);
  const request = (method: string, path: string, body: Uint8Array, maxBytes: number) => send(method, path, body, maxBytes, signer);
  const empty = new Uint8Array();
  const get = async (name: string, maxBytes: number): Promise<Uint8Array | null> => {
    checkObjectName(name);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new SyncError('size', 'Invalid read limit');
    const reply = await request('GET', `/o/${name}`, empty, maxBytes);
    if (reply.status === 404) return null;
    if (reply.status !== 200) throw new NeuronServerError(reply.status);
    return reply.bytes;
  };
  return {
    async putOnce(name, bytes) {
      checkObjectName(name);
      const reply = await request('PUT', `/o/${name}`, bytes, 4096);
      if (reply.status === 201) return 'created';
      if (reply.status !== 409) throw new NeuronServerError(reply.status);
      // An earlier attempt may have stored it before its reply was lost: same bytes means ours.
      if (reply.attempt > 1) {
        const existing = await get(name, bytes.length).catch((e: unknown) => { if (e instanceof SyncError && e.code === 'size') return null; throw e; });
        if (existing && Buffer.from(existing).equals(Buffer.from(bytes))) return 'created';
      }
      return 'exists';
    },
    get,
    async list(prefix, startAfter) {
      checkListPrefix(prefix, startAfter);
      const out: string[] = [];
      let after = startAfter;
      for (;;) {
        const params = new URLSearchParams({ prefix });
        if (after) params.set('after', after);
        const reply = await request('GET', `/list?${params}`, empty, 1024 * 1024);
        if (reply.status !== 200) throw new NeuronServerError(reply.status);
        const page = parseListingPage(reply.bytes, prefix, after, out.at(-1));
        out.push(...page.names);
        if (out.length > (options.maxListNames ?? 2_000_000)) throw new SyncError('size', 'The Neuron server sent a listing that is too long.');
        if (page.next === null) return out;
        after = page.next;
      }
    },
    async remove(name) {
      checkObjectName(name);
      if (!name.startsWith('mailbox/')) throw new SyncError('name', 'Only mailbox objects may be removed');
      const reply = await request('DELETE', `/o/${name}`, empty, 4096);
      // 403: an append-only server keeps mailbox messages; pairing ignores stale ones.
      if (![204, 404, 403].includes(reply.status)) throw new NeuronServerError(reply.status);
    },
  };
}

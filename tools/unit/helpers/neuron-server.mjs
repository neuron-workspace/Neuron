// The real Neuron Server (server/lib/app.mjs), in process on a loopback port, for
// the sync tests. `enroll` mints a one-time token and spends it for a device.
// Rate limits are lifted: the scenario suites make many quick requests.
// testKey() is an Ed25519 device key that signs requests the way the client does;
// raw() sends a request exactly as given (no URL normalisation, unlike fetch).
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { startServer } from '../../../server/lib/app.mjs';
import { deriveDeviceId, mintToken } from '../../../server/lib/auth.mjs';

export async function startTestServer({ dataDir, objectsDir, ...options }) {
  const running = await startServer({ dataDir, objectsDir, host: '127.0.0.1', port: 0, rate: 1_000_000, log: () => {}, ...options });
  const token = () => mintToken(dataDir, 15).token;
  const enroll = async (deviceId, publicKey, t = token()) => (await raw(running.origin, 'POST', '/enroll', {}, JSON.stringify({ token: t, deviceId, publicKey }))).status;
  return { ...running, token, enroll };
}

export const sha256 = (body) => createHash('sha256').update(body).digest('hex');

export function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw32 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const deviceId = deriveDeviceId(raw32);
  /** Signed headers for (method, url, body); `overrides` replaces any of them afterwards. */
  const headers = (method, url, body = '', overrides = {}, time = Date.now()) => {
    const nonce = randomBytes(16).toString('hex');
    const sig = sign(null, Buffer.from(`${method}\n${url}\n${sha256(body)}\n${time}\n${nonce}`), privateKey).toString('hex');
    return { 'x-neuron-device': deviceId, 'x-neuron-time': String(time), 'x-neuron-nonce': nonce, 'x-neuron-sig': sig, ...overrides };
  };
  return { deviceId, publicKey: raw32.toString('hex'), headers, sign: (message) => sign(null, message, privateKey) };
}

export function raw(origin, method, path, headers = {}, body = '') {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, method, path, headers: { ...headers, 'content-length': Buffer.byteLength(body) }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('latin1'), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A signed request through raw(). */
export const signed = (origin, key, method, path, body = '', overrides = {}) => raw(origin, method, path, key.headers(method, path, body, overrides), body);

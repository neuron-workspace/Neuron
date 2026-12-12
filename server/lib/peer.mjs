// A device's peer listener (P4a): the object server over this device's local replica,
// TLS only. No enrolment: the allowed devices come from the caller, read each request
// from the verified registry of the local replica (active devices only). mailbox/ is
// never listed, served or accepted; append-only; the server's size and quota caps apply.
// `accept(name, read)` is the caller's admission check for uploads (peer-replica.ts).
import path from 'node:path';
import { startServer } from './app.mjs';

const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`);

/** `allowedDevices()` returns [{ deviceId, signPub }]; `cert`/`key` are PEM text or files. Loopback unless `host` says otherwise. */
export async function startPeerListener({ replicaDir, allowedDevices, cert, key, host = '127.0.0.1', port = 0, accept, ...limits }) {
  if (typeof replicaDir !== 'string' || !path.isAbsolute(replicaDir) || typeof allowedDevices !== 'function' || !cert || !key) {
    throw new Error('A peer listener needs an absolute replica folder, the verified devices and TLS credentials');
  }
  if (accept !== undefined && typeof accept !== 'function') throw new Error('accept must be a function');
  const known = ['maxObjectBytes', 'quotaBytes', 'quotaObjects', 'rate', 'log'];
  for (const name of Object.keys(limits)) if (!known.includes(name)) throw new Error(`Unknown peer listener option ${name}`);
  // Only well-formed entries; auth.mjs also checks that each key derives its id.
  const devices = () => {
    const list = allowedDevices();
    return Array.isArray(list) ? list.filter((d) => d && HEX(32).test(d.deviceId) && HEX(64).test(d.signPub)) : [];
  };
  return startServer({
    rate: 60_000, ...limits, dataDir: replicaDir, peerObjectsDir: replicaDir, allowedDevices: devices,
    accept, cert, key, host, port, appendOnly: true,
  });
}

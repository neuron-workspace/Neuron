// Devices, one-time enrolment tokens and request signatures. State lives in
// <data>/server/{devices,tokens}, never among the objects. A token is 32 hex of
// id + 64 hex of secret; only SHA-256(secret) is stored, compared in constant
// time, and the file is deleted on use. Every request is signed with the
// device's Ed25519 key over "method\npath\nbody-sha256\ntime\nnonce".
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { blake2b } from './blake2b.mjs';

export const SKEW_MS = 120_000;
const NONCE_TTL_MS = 2 * SKEW_MS + 10_000;
const MAX_NONCES = 200_000;
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`);
const isHex = (value, n) => typeof value === 'string' && HEX(n).test(value);

export function stateDirs(dataDir) {
  const base = path.join(dataDir, 'server');
  const dirs = { tokens: path.join(base, 'tokens'), devices: path.join(base, 'devices') };
  for (const dir of [dataDir, base, dirs.tokens, dirs.devices]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dirs;
}

/** The device id Neuron derives from a signing key (src/main/sync/keys.ts). */
export const deriveDeviceId = (publicKey) => blake2b(publicKey, 32).subarray(0, 16).toString('hex');

function readToken(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isHex(saved?.hash, 64) && Number.isSafeInteger(saved?.expires) ? saved : null;
  } catch { return null; }
}

/** A fresh token, valid for `minutes`. Expired ones are removed on the way. */
export function mintToken(dataDir, minutes, now = Date.now()) {
  const { tokens } = stateDirs(dataDir);
  for (const name of fs.readdirSync(tokens)) {
    const saved = readToken(path.join(tokens, name));
    // A concurrent enrolment can temporarily move an unexpired token out of the way.
    if (saved && saved.expires < now) fs.rmSync(path.join(tokens, name), { force: true });
  }
  const id = randomBytes(16).toString('hex'), secret = randomBytes(32);
  const record = { v: 1, hash: sha256(secret).toString('hex'), expires: now + minutes * 60_000 };
  fs.writeFileSync(path.join(tokens, id), JSON.stringify(record), { flag: 'wx', mode: 0o600 }); // nosemgrep: sync-fs-write -- exclusive create, owner-only
  return { token: id + secret.toString('hex'), expires: record.expires };
}

export function listDevices(dataDir) {
  return fs.readdirSync(stateDirs(dataDir).devices).filter((n) => isHex(n, 32)).sort();
}

export function revokeDevice(dataDir, deviceId) {
  try { fs.unlinkSync(path.join(stateDirs(dataDir).devices, deviceId)); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function loadKey(raw) {
  try { return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' }); } catch { return null; }
}

export function createAuth({ dataDir, allowedDevices, now = () => Date.now() }) {
  const dirs = allowedDevices ? null : stateDirs(dataDir);
  const decoy = generateKeyPairSync('ed25519').publicKey;
  const nonces = new Map(); // insertion order = expiry order
  const deviceKey = (id) => {
    if (allowedDevices) {
      const text = allowedDevices().find((device) => device.deviceId === id)?.signPub;
      if (!isHex(text, 64)) return null;
      const raw = Buffer.from(text, 'hex');
      return deriveDeviceId(raw) === id ? loadKey(raw) : null;
    }
    let text;
    try { text = fs.readFileSync(path.join(dirs.devices, id), 'utf8').trim(); } catch { return null; }
    return isHex(text, 64) ? loadKey(Buffer.from(text, 'hex')) : null;
  };
  const sweep = (t) => { for (const [k, expires] of nonces) { if (expires > t) break; nonces.delete(k); } };

  /**
   * Header checks that need no secret. An unknown device gets a decoy key and
   * the same path as a known one, so timing does not reveal who is enrolled.
   */
  function precheck(headers) {
    const device = headers['x-neuron-device'], time = headers['x-neuron-time'];
    const nonce = headers['x-neuron-nonce'], sig = headers['x-neuron-sig'];
    if (!isHex(device, 32) || !isHex(nonce, 32) || !isHex(sig, 128) || typeof time !== 'string' || !/^[1-9]\d{12}$/.test(time)) return null;
    const t = now();
    if (Math.abs(t - Number(time)) > SKEW_MS) return null;
    sweep(t);
    if (nonces.has(`${device}:${nonce}`)) return null;
    const key = deviceKey(device);
    return { device, time, nonce, sig, key: key ?? decoy, known: !!key };
  }

  /** 'ok', 'denied', or 'busy' (the replay cache is full: refuse rather than forget). */
  function check(ctx, method, url, bodyDigestHex) {
    const message = Buffer.from(`${method}\n${url}\n${bodyDigestHex}\n${ctx.time}\n${ctx.nonce}`);
    let good = false;
    try { good = verify(null, message, ctx.key, Buffer.from(ctx.sig, 'hex')); } catch { good = false; }
    if (!good || !ctx.known) return 'denied';
    const t = now(), k = `${ctx.device}:${ctx.nonce}`;
    sweep(t);
    if (nonces.has(k)) return 'denied';
    if (nonces.size >= MAX_NONCES) return 'busy';
    nonces.set(k, t + NONCE_TTL_MS);
    return 'ok';
  }

  /** 'ok', 'exists' (a valid token for a device already enrolled), or 'denied' for everything else. */
  function enroll(body) {
    if (!dirs) return 'denied';
    let data;
    try { data = JSON.parse(body.toString('utf8')); } catch { return 'denied'; }
    const { token, deviceId, publicKey } = data && typeof data === 'object' ? data : {};
    if (!isHex(token, 96) || !isHex(deviceId, 32) || !isHex(publicKey, 64)) return 'denied';
    const raw = Buffer.from(publicKey, 'hex');
    const file = path.join(dirs.tokens, token.slice(0, 32));
    const saved = readToken(file);
    const expected = saved ? Buffer.from(saved.hash, 'hex') : randomBytes(32);
    const matches = timingSafeEqual(sha256(Buffer.from(token.slice(32), 'hex')), expected) && !!saved;
    if (!matches) return 'denied';
    if (saved.expires < now()) { fs.rmSync(file, { force: true }); return 'denied'; }
    if (deriveDeviceId(raw) !== deviceId || !loadKey(raw)) return 'denied';
    const target = path.join(dirs.devices, deviceId);
    const suffix = randomBytes(16).toString('hex');
    const claimed = path.join(dirs.tokens, '.claim-' + suffix);
    const staged = path.join(dirs.devices, '.incoming-' + suffix);
    // Claim the token across processes so only one request can publish a device.
    try { fs.renameSync(file, claimed); } catch (e) { if (e.code === 'ENOENT') return 'denied'; throw e; }
    let published = false;
    try {
      fs.writeFileSync(staged, `${publicKey}\n`, { flag: 'wx', mode: 0o600 }); // nosemgrep: sync-fs-write -- exclusive create, owner-only
      try {
        fs.linkSync(staged, target);
        published = true;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } finally {
      try {
        if (published) fs.rmSync(claimed, { force: true });
        else fs.renameSync(claimed, file);
      } finally {
        fs.rmSync(staged, { force: true });
      }
    }
    return published ? 'ok' : 'exists';
  }

  return { precheck, check, enroll };
}

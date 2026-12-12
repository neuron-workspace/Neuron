#!/usr/bin/env node
// Neuron escape hatch: get your files back from a sync folder with only Node and
// libsodium (libsodium-wrappers-sumo 0.8.4). No Neuron, no Electron, no app state.
// Written from docs/sync/format-v1.md, independently of src/main/sync.
//
//   NEURON_RECOVERY_KEY=... node neuron-decrypt.mjs --store <folder> --out <dir> [--history]
//   node neuron-decrypt.mjs --store <folder> --out <dir> --recovery-key -   (key on stdin)
// Every commit signature and every blob is verified before anything is written.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const USAGE = 'Usage: node neuron-decrypt.mjs --store <sync folder> --out <new empty folder> [--history]\n'
  + 'The recovery key is read from NEURON_RECOVERY_KEY, or from stdin with --recovery-key -.';
const EXIT = { usage: 1, key: 2, store: 3, output: 4 };

class Stop extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}
const stop = (kind, message) => { throw new Stop(kind, message); };
const bad = (message) => stop('store', `The sync folder failed verification: ${message}. Nothing was written.`);

// --- arguments and the recovery key -------------------------------------------

function parseArgs(argv) {
  const options = { history: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--history') options.history = true;
    else if (arg === '--help' || arg === '-h') stop('usage', USAGE);
    else if (['--store', '--out', '--recovery-key'].includes(arg) && i + 1 < argv.length) options[arg.slice(2)] = argv[++i];
    else stop('usage', `Unknown or incomplete argument: ${arg}\n${USAGE}`);
  }
  if (!options.store || !options.out) stop('usage', USAGE);
  return options;
}

function readKeyText(options) {
  if (options['recovery-key'] === '-') return fs.readFileSync(0, 'utf8');
  if (options['recovery-key'] !== undefined) return options['recovery-key'];
  if (process.env.NEURON_RECOVERY_KEY) return process.env.NEURON_RECOVERY_KEY;
  stop('usage', `No recovery key given.\n${USAGE}`);
}

const require = createRequire(import.meta.url);
const sodium = require('libsodium-wrappers-sumo');
await sodium.ready;
const s = sodium;
const enc = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const unhex = (text) => new Uint8Array(Buffer.from(text, 'hex'));
const isHex = (value, bytes) => typeof value === 'string' && new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(value);
const hash32 = (bytes, key = null) => s.crypto_generichash(32, bytes, key);
const subkey = (wk, id) => s.crypto_kdf_derive_from_key(32, id, 'nsyncv1_', wk);
const SUBKEY = { commit: 1, blobid: 2, blobkey: 5 };
const deviceIdOf = (signPub) => hex(hash32(signPub).subarray(0, 16));
const equalBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** §5: Crockford base32, 52 data characters, 2 checksum characters. */
function parseRecoveryKey(text) {
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  if (typeof text !== 'string' || text.length > 256) stop('key', 'That is not a recovery key: it is too long.');
  const chars = text.trim().toUpperCase().replace(/[\s-]+/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (chars.length !== 54) stop('key', `A recovery key has 54 characters; this has ${chars.length}.`);
  const values = [...chars].map((c) => ALPHABET.indexOf(c));
  if (values.includes(-1)) stop('key', 'The recovery key contains a character that cannot appear in one.');
  const key = new Uint8Array(32);
  let buffer = 0, bits = 0, index = 0;
  for (let i = 0; i < 52; i++) {
    buffer = (buffer << 5) | values[i]; bits += 5;
    if (bits >= 8) { key[index++] = (buffer >>> (bits - 8)) & 0xff; bits -= 8; buffer &= (1 << bits) - 1; }
  }
  const digest = hash32(key);
  const sum = (digest[0] << 2) | (digest[1] >>> 6);
  if (buffer !== 0 || sum !== ((values[52] << 5) | values[53])) stop('key', 'The recovery key has a typo: check each group against the original.');
  return key;
}

// --- the store: a plain folder, read with size limits and no links -------------

const NAMES = {
  commit: /^log\/([0-9a-f]{32})\/([1-9][0-9]{0,15})\.c$/,
  recovery: /^keys\/([1-9][0-9]{0,9})\/recovery\.env$/,
};

function openStore(root) {
  const absolute = path.resolve(root);
  let stat;
  try { stat = fs.lstatSync(absolute); } catch { stop('store', `No sync folder at ${absolute}.`); }
  if (!stat.isDirectory()) stop('store', `${absolute} is not a folder.`);
  const base = fs.realpathSync(absolute);
  const checkDirectory = (dir) => {
    if (path.relative(dir, fs.realpathSync(dir)) !== '') bad('the sync folder contains a linked directory');
  };
  const read = (name, max) => {
    const full = path.join(base, ...name.split('/'));
    const dir = path.dirname(full);
    let fd;
    try {
      checkDirectory(dir);
      fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (e.code === 'ELOOP') bad(`${name} is not a plain file`);
      throw e;
    }
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(full, { bigint: true });
      if (!opened.isFile() || !named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) bad(`${name} is not a plain file`);
      checkDirectory(dir);
      if (opened.size > max) bad(`${name} is larger than its format allows`);
      // Read one byte beyond the measured size to detect growth without an unbounded read.
      const bytes = Buffer.allocUnsafe(Number(opened.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== Number(opened.size)) bad(`${name} changed while it was read`);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, length);
    } finally {
      fs.closeSync(fd);
    }
  };
  const list = (dir) => {
    const out = [];
    const walk = (rel) => {
      let entries;
      const full = path.join(base, ...rel.split('/'));
      try {
        checkDirectory(full);
        entries = fs.readdirSync(full, { withFileTypes: true });
      } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      for (const e of entries) {
        const name = `${rel}/${e.name}`;
        if (e.isSymbolicLink()) bad(`${name} is a link; sync folders never contain links`);
        if (e.isDirectory()) walk(name);
        else if (e.isFile()) out.push(name);
      }
    };
    walk(dir);
    return out.sort();
  };
  return { read, list };
}

// --- canonical headers (§2) ----------------------------------------------------

function canonicalHeader(bytes, spec) {
  let record;
  try { record = JSON.parse(strictUtf8.decode(bytes)); } catch { bad('a header is not JSON'); }
  if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).length !== spec.length) bad('a header has the wrong fields');
  const parts = spec.map(([key, type]) => {
    const value = record[key];
    if (!Object.hasOwn(record, key) || (type === 'int' ? !Number.isSafeInteger(value) || value < 0 : typeof value !== 'string')) bad(`header field ${key} is malformed`);
    return `${JSON.stringify(key)}:${type === 'int' ? String(value) : JSON.stringify(value)}`;
  });
  if (!equalBytes(enc.encode(`{${parts.join(',')}}`), bytes)) bad('a header is not in canonical form');
  return record;
}

function readManifest(store) {
  const bytes = store.read('neuron-sync.json', 512);
  if (!bytes) stop('store', 'This folder has no neuron-sync.json: it is not a Neuron sync folder.');
  let manifest;
  try { manifest = JSON.parse(strictUtf8.decode(bytes)); } catch { bad('neuron-sync.json is not JSON'); }
  if (!manifest || manifest.format !== 'neuron-sync' || manifest.version !== 1 || !isHex(manifest.workspaceId, 16) || Object.keys(manifest).length !== 3) bad('neuron-sync.json is not a version 1 manifest');
  return manifest.workspaceId;
}

/** §8 kind 2: AEAD(H(bound) ‖ WK, AD = bound) under kdf(RK, 1, "nsyncrk1"). */
function openRecoveryEnvelope(bytes, workspaceId, epoch, recoveryKey) {
  const header = enc.encode(`{"workspaceId":"${workspaceId}","epoch":${epoch},"recipient":"recovery"}`);
  const boundEnd = 8 + header.length;
  const prefixOk = bytes.length === boundEnd + 104 && equalBytes(bytes.subarray(0, 5), enc.encode('NSYE\x01')) && bytes[5] === 2
    && ((bytes[6] << 8) | bytes[7]) === header.length && equalBytes(bytes.subarray(8, boundEnd), header);
  if (!prefixOk) bad(`keys/${epoch}/recovery.env is not a recovery envelope for this workspace and epoch`);
  const bound = bytes.subarray(0, boundEnd);
  const wrapping = s.crypto_kdf_derive_from_key(32, 1, 'nsyncrk1', recoveryKey);
  let plain;
  try { plain = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, bytes.subarray(boundEnd + 24), bound, bytes.subarray(boundEnd, boundEnd + 24), wrapping); }
  catch { stop('key', `This recovery key does not open this sync folder (keys/${epoch}/recovery.env). Check that it belongs to this workspace.`); }
  if (plain.length !== 64 || !equalBytes(plain.subarray(0, 32), hash32(bound))) bad(`keys/${epoch}/recovery.env header binding does not match`);
  return plain.slice(32);
}

function readDiscovery(store, deviceId) {
  const bytes = store.read(`devices/${deviceId}.json`, 512);
  if (!bytes) bad(`devices/${deviceId}.json is missing`);
  const id = canonicalHeader(bytes, [['format', 'string'], ['version', 'int'], ['deviceId', 'string'], ['boxPub', 'string'], ['signPub', 'string']]);
  if (id.format !== 'neuron-sync-device' || id.version !== 1 || !isHex(id.signPub, 32) || !isHex(id.boxPub, 32)) bad(`devices/${deviceId}.json is not a device identity`);
  if (id.deviceId !== deviceId || deviceIdOf(unhex(id.signPub)) !== deviceId) bad(`devices/${deviceId}.json does not derive its own device id`);
  return id.signPub;
}

// --- commits (§7): signature first, then header, then decrypt, then body ------

const COMMIT_HEADER = [['format', 'string'], ['version', 'int'], ['workspaceId', 'string'], ['epoch', 'int'], ['deviceId', 'string'], ['seq', 'int']];

function decodeCommit(name, bytes, signPub, workspaceId, seq, keys) {
  if (bytes.length < 113 || bytes.length > 16 * 1024 * 1024) bad(`${name} has an impossible size`);
  if (!equalBytes(bytes.subarray(0, 5), enc.encode('NSYC\x01'))) bad(`${name} is not a version 1 commit`);
  const headerEnd = 7 + ((bytes[5] << 8) | bytes[6]);
  if (headerEnd < 9 || headerEnd > 7 + 1024 || bytes.length < headerEnd + 24 + 16 + 64) bad(`${name} has a malformed header length`);
  let valid = false;
  try { valid = s.crypto_sign_verify_detached(bytes.subarray(-64), bytes.subarray(0, -64), unhex(signPub)); } catch { valid = false; }
  if (!valid) bad(`the signature of ${name} does not verify (the commit was changed or forged)`);
  const header = canonicalHeader(bytes.subarray(7, headerEnd), COMMIT_HEADER);
  if (header.format !== 'neuron-sync' || header.version !== 1 || header.deviceId !== deviceIdOf(unhex(signPub))) bad(`${name} names another device than its signer`);
  if (header.workspaceId !== workspaceId || header.seq !== seq) bad(`${name} belongs to another workspace or position`);
  const wk = keys.get(header.epoch);
  if (!wk) bad(`${name} uses epoch ${header.epoch}, which has no recovery envelope`);
  let plain;
  try { plain = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, bytes.subarray(headerEnd + 24, -64), bytes.subarray(0, headerEnd), bytes.subarray(headerEnd, headerEnd + 24), subkey(wk, SUBKEY.commit)); }
  catch { bad(`${name} does not decrypt`); }
  let body;
  try { body = JSON.parse(strictUtf8.decode(plain)); } catch { bad(`${name} body is not JSON`); }
  checkBody(name, body, header.epoch);
  return { header, body, hash: hex(hash32(bytes)) };
}

const isCount = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const exactKeys = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

function checkContent(content) {
  if (!exactKeys(content, ['chunks', 'size', 'sha']) || !Array.isArray(content.chunks) || content.chunks.length > 801 || !isHex(content.sha, 32) || !isCount(content.size, 100 * 1024 * 1024)) return false;
  let sum = 0;
  for (const c of content.chunks) {
    if (!exactKeys(c, ['blobId', 'blobKey', 'size']) || !isHex(c.blobId, 32) || !isHex(c.blobKey, 32) || !isCount(c.size, 2 * 1024 * 1024) || c.size < 1) return false;
    sum += c.size;
  }
  return sum === content.size;
}

/** The parts of the §7 body schema this script relies on. */
function checkBody(name, b, epoch) {
  const fail = (why) => bad(`${name}: ${why}`);
  if (!exactKeys(b, ['parents', 'seenVector', 'epoch', 'time', 'changes', 'deviceOps'])) fail('body has the wrong fields');
  if (b.epoch !== epoch || !isCount(b.time)) fail('body epoch or time is malformed');
  if (!Array.isArray(b.parents) || b.parents.length > 64 || !b.parents.every((p) => isHex(p, 32)) || new Set(b.parents).size !== b.parents.length) fail('parents are malformed');
  if (!b.seenVector || typeof b.seenVector !== 'object' || Array.isArray(b.seenVector)) fail('seenVector is malformed');
  const seen = Object.entries(b.seenVector);
  if (seen.length > 1024 || !seen.every(([d, n]) => isHex(d, 16) && isCount(n))) fail('seenVector is malformed');
  if (!Array.isArray(b.changes) || b.changes.length > 20000) fail('changes are malformed');
  for (const c of b.changes) {
    const shaped = exactKeys(c, ['path', 'kind', 'base', 'content', 'mode']) && c.mode === 'file' && typeof c.path === 'string'
      && c.path.length > 0 && !c.path.includes('\0') && Buffer.byteLength(c.path) <= 1024 && c.path.isWellFormed();
    const put = c?.kind === 'put' && (c.base === null || isHex(c.base, 32)) && checkContent(c.content);
    const del = c?.kind === 'delete' && isHex(c.base, 32) && c.content === null;
    if (!shaped || !(put || del)) fail('a change is malformed');
  }
  if (new Set(b.changes.map((c) => c.path)).size !== b.changes.length) fail('a path appears twice');
  if (!Array.isArray(b.deviceOps) || b.deviceOps.length > 64) fail('deviceOps are malformed');
  for (const op of b.deviceOps) {
    const ok = (op?.op === 'add' && exactKeys(op, ['op', 'deviceId', 'boxPub', 'signPub', 'label']) && isHex(op.boxPub, 32) && isHex(op.signPub, 32)
        && typeof op.label === 'string' && op.label.length > 0 && deviceIdOf(unhex(op.signPub)) === op.deviceId)
      || (op?.op === 'remove' && exactKeys(op, ['op', 'deviceId']) && isHex(op.deviceId, 16))
      || (op?.op === 'rotate' && exactKeys(op, ['op', 'epoch', 'check']) && isCount(op.epoch, 2 ** 31) && op.epoch > epoch && isHex(op.check, 32));
    if (!ok) fail('a device operation is malformed');
  }
  if (b.deviceOps.filter((op) => op.op === 'rotate').length > 1) fail('more than one rotation');
}

// --- replay (§14): causal order, registry authority, epochs --------------------

function replay(logs) {
  const todo = new Map(logs.map((l) => [l.hash, l]));
  if (todo.size !== logs.length) bad('two log positions hold the same commit');
  const byPosition = new Map(logs.map((l) => [`${l.header.deviceId}/${l.header.seq}`, l]));
  const byHash = new Map(logs.map((l) => [l.hash, l]));
  const hwm = Object.create(null), registry = new Map(), tree = new Map(), ordered = [];
  let epoch = 1;
  const ancestor = (from, target) => {
    const stack = [from], seen = new Set();
    while (stack.length) {
      const h = stack.pop();
      if (h === target) return true;
      if (seen.has(h)) continue;
      seen.add(h); stack.push(...(byHash.get(h)?.body.parents ?? []));
    }
    return false;
  };
  while (todo.size) {
    const ready = [...todo.values()].filter((c) => c.header.seq === (hwm[c.header.deviceId] ?? 0) + 1
      && c.body.parents.every((p) => !todo.has(p) && byHash.has(p)) && Object.entries(c.body.seenVector).every(([d, n]) => (hwm[d] ?? 0) >= n))
      .sort((a, b) => (a.hash < b.hash ? -1 : 1));
    if (!ready.length) bad('the log has a gap or a missing causal dependency');
    const c = ready[0], { header: h, body: b } = c;
    if (h.epoch !== epoch) bad(`${c.name} uses an obsolete or unannounced key epoch`);
    if ((b.seenVector[h.deviceId] ?? 0) !== h.seq - 1) bad(`${c.name} has an inconsistent seenVector`);
    const previous = byPosition.get(`${h.deviceId}/${h.seq - 1}`);
    if (previous && !b.parents.some((p) => ancestor(p, previous.hash))) bad(`${c.name} does not descend from its own predecessor`);
    for (const p of b.parents) {
      const parent = byHash.get(p);
      if ((b.seenVector[parent.header.deviceId] ?? 0) < parent.header.seq) bad(`${c.name} seenVector does not cover a parent`);
      for (const [d, n] of Object.entries(parent.body.seenVector)) if ((b.seenVector[d] ?? 0) < n) bad(`${c.name} seenVector regressed`);
    }
    const self = registry.get(h.deviceId);
    const selfAdds = b.deviceOps.filter((op) => op.op === 'add' && op.deviceId === h.deviceId);
    if (!self?.active && (self || h.seq !== 1 || selfAdds.length !== 1 || b.deviceOps.length !== 1)) bad(`${c.name} is signed by a device that was never authorised`);
    if (!ordered.length && (h.seq !== 1 || b.parents.length || Object.values(b.seenVector).some((n) => n !== 0))) bad('the genesis commit is invalid');
    if (ordered.length && !b.parents.length) bad(`${c.name} claims to be a second genesis`);
    for (const op of b.deviceOps) {
      const old = registry.get(op.deviceId);
      if (op.op === 'add') {
        if (op.deviceId === h.deviceId && h.seq !== 1) bad('a device added itself after its first commit');
        if (old && (old.boxPub !== op.boxPub || old.signPub !== op.signPub || !old.active)) bad('a device identity was substituted or re-added');
        registry.set(op.deviceId, { signPub: op.signPub, boxPub: op.boxPub, label: op.label, active: true });
      } else if (op.op === 'remove') {
        if (!old?.active) bad('a removal names an unauthorised device');
        registry.set(op.deviceId, { ...old, active: false });
      } else {
        if (op.epoch !== epoch + 1) bad('a rotation skips an epoch');
        epoch = op.epoch;
        c.rotation = op;
      }
    }
    const label = registry.get(h.deviceId).label;
    for (const change of b.changes) fold(tree, change.path, change.base, { content: change.content, epoch: h.epoch, hash: c.hash, label, time: b.time, name: c.name });
    hwm[h.deviceId] = h.seq;
    todo.delete(c.hash); ordered.push(c);
  }
  return { ordered, registry, tree, epoch };
}

/** planner.foldChange: a change consumes only the version it saw; concurrent edits survive. */
function fold(tree, p, base, version) {
  const survivors = (tree.get(p) ?? []).filter((v) => v.content && v.content.sha !== base);
  if (version.content) {
    const equal = survivors.findIndex((v) => v.content.sha === version.content.sha);
    if (equal < 0) survivors.push(version);
    else if (version.hash > survivors[equal].hash) survivors[equal] = version;
  }
  tree.set(p, survivors.length ? survivors.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)) : [version]);
}

// --- blobs (§6) and file content ------------------------------------------------

const BLOB_MIN = 29 + 4096 + 17, BLOB_MAX = 29 + 2359296 + 36 * 17, PIECE = 65536 + 17;

function decodeBlob(name, bytes, blobKey) {
  if (bytes.length < BLOB_MIN || bytes.length > BLOB_MAX || !equalBytes(bytes.subarray(0, 5), enc.encode('NSYB\x01'))) bad(`${name} is not a version 1 blob`);
  const head = bytes.subarray(0, 5), body = bytes.subarray(29);
  const count = Math.ceil(body.length / PIECE);
  if (body.length % PIECE !== 0 && body.length % PIECE <= 17) bad(`${name} ends inside a message`);
  const pieces = [];
  try {
    const state = s.crypto_secretstream_xchacha20poly1305_init_pull(bytes.subarray(5, 29), blobKey);
    for (let i = 0; i < count; i++) {
      const r = s.crypto_secretstream_xchacha20poly1305_pull(state, body.subarray(i * PIECE, (i + 1) * PIECE), head);
      const final = r && r.tag === s.crypto_secretstream_xchacha20poly1305_TAG_FINAL;
      if (!r || final !== (i === count - 1)) throw new Error('tag');
      pieces.push(r.message);
    }
  } catch { bad(`${name} does not authenticate (the blob was changed or truncated)`); }
  const padded = Buffer.concat(pieces);
  let chunk;
  try { chunk = s.unpad(padded, padded.length); } catch { bad(`${name} has invalid padding`); }
  return chunk;
}

function readContent(store, keys, version) {
  const wk = keys.get(version.epoch);
  const idKey = subkey(wk, SUBKEY.blobid);
  const out = Buffer.alloc(version.content.size);
  let offset = 0;
  for (const ref of version.content.chunks) {
    const name = `blobs/${ref.blobId.slice(0, 2)}/${ref.blobId}`;
    const bytes = store.read(name, BLOB_MAX);
    if (!bytes) bad(`${name} is missing (named by ${version.name})`);
    const chunk = decodeBlob(name, bytes, unhex(ref.blobKey));
    if (chunk.length !== ref.size || hex(hash32(chunk, idKey)) !== ref.blobId) bad(`${name} does not match its signed reference`);
    out.set(chunk, offset); offset += chunk.length;
  }
  if (hex(hash32(out, idKey)) !== version.content.sha) bad(`a file in ${version.name} does not match its signed hash`);
  return out;
}

// --- output: a new empty folder; names validated like portable-path -----------

const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

/** Null when `p` is a safe workspace-relative path, else the reason. */
function unsafe(p) {
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.length > 1024) return 'absolute or too long';
  for (const segment of p.split('/')) {
    if (!segment || segment === '.' || segment === '..') return 'empty, . or .. segment';
    if (/[<>:"\\|?*\u0000-\u001f\u007f]/.test(segment)) return 'character Windows refuses';
    if (/[. ]$/.test(segment) || Buffer.byteLength(segment) > 255) return 'trailing dot or space, or a name over 255 bytes';
    if (RESERVED.test(segment.split('.')[0].trimEnd())) return 'Windows device name';
    if (/^\.git$/i.test(segment) || /^git~[0-9]+$/i.test(segment)) return 'repository internals';
  }
  return null;
}

function prepareOut(out) {
  const full = path.resolve(out);
  let stat = null;
  try { stat = fs.lstatSync(full); } catch { /* created below */ }
  if (stat && (!stat.isDirectory() || fs.readdirSync(full).length)) stop('output', `${full} must be a new or empty folder.`);
  return full;
}

function writeInside(root, relative, bytes) {
  const target = path.resolve(root, ...relative.split('/'));
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) stop('output', `Refused to write outside the output folder: ${relative}`);
  let dir = root;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    dir = path.join(dir, part);
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (!fs.lstatSync(dir).isDirectory()) stop('output', `Refused to write through a link: ${relative}`);
  }
  fs.writeFileSync(target, bytes, { flag: 'wx' });
}

const splitName = (p) => {
  const slash = p.lastIndexOf('/'), file = p.slice(slash + 1), dot = file.lastIndexOf('.');
  return { dir: p.slice(0, slash + 1), stem: dot > 0 ? file.slice(0, dot) : file, ext: dot > 0 ? file.slice(dot) : '' };
};
const clean = (text, max) => text.normalize('NFC').replace(/[^\p{L}\p{N}_ -]/gu, '_').slice(0, max);
const day = (time) => (time <= 253402300799999 ? new Date(time).toISOString().slice(0, 10) : '1970-01-01');

function renamed(p, version, tag) {
  const { dir, stem, ext } = splitName(p);
  const name = `${dir}${clean(stem, 48) || 'file'} (${tag}, ${clean(version.label, 24) || 'device'}, ${day(version.time)} ${version.content.sha.slice(0, 8)})${ext.replace(/[^.a-zA-Z0-9]/g, '').slice(0, 16)}`;
  return unsafe(name) ? `Recovered ${hex(hash32(enc.encode(p))).slice(0, 12)} (${tag} ${version.content.sha.slice(0, 8)}).bin` : name;
}

/** The files to write: each path's newest version, other live versions as conflict copies. */
function plan(view, history) {
  const files = [], refused = [];
  for (const [p, versions] of [...view.tree].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const live = versions.filter((v) => v.content).sort((a, b) => (a.hash > b.hash ? -1 : 1));
    const reason = unsafe(p);
    if (reason && live.length) refused.push(`${JSON.stringify(p)}: ${reason}`);
    live.forEach((v, i) => files.push({ path: i === 0 && !reason ? p.normalize('NFC') : renamed(p, v, reason ? 'recovered' : 'conflict'), version: v }));
  }
  if (history) {
    for (const c of view.ordered) for (const change of c.body.changes) if (change.content) {
      const version = { content: change.content, epoch: c.header.epoch, label: view.registry.get(c.header.deviceId).label, time: c.body.time, name: c.name };
      const name = unsafe(change.path) ? renamed(change.path, version, 'recovered') : change.path.normalize('NFC');
      const { dir, stem, ext } = splitName(name);
      files.push({ path: `.neuron-history/${dir}${stem} (${c.header.deviceId.slice(0, 8)} ${c.header.seq})${ext}`, version });
    }
  }
  return { files, refused };
}

// --- main ------------------------------------------------------------------------

function run(options) {
  const recoveryKey = parseRecoveryKey(readKeyText(options));
  const store = openStore(options.store);
  const workspaceId = readManifest(store);
  const keys = new Map();
  const epochs = store.list('keys').map((n) => NAMES.recovery.exec(n)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  if (!epochs.length || epochs[0] !== 1) bad('the recovery envelope for epoch 1 is missing');
  for (const epoch of epochs) keys.set(epoch, openRecoveryEnvelope(store.read(`keys/${epoch}/recovery.env`, 1024), workspaceId, epoch, recoveryKey));

  const signers = new Map(), logs = [], signed = [];
  for (const name of store.list('log')) {
    const match = NAMES.commit.exec(name);
    if (!match) continue;
    const [, deviceId, seqText] = match;
    if (!signers.has(deviceId)) signers.set(deviceId, readDiscovery(store, deviceId));
    const bytes = store.read(name, 16 * 1024 * 1024);
    let valid = false;
    try { valid = bytes.length >= 64 && s.crypto_sign_verify_detached(bytes.subarray(-64), bytes.subarray(0, -64), unhex(signers.get(deviceId))); } catch { /* invalid signature */ }
    if (!valid) bad(`the signature of ${name} does not verify (the commit was changed or forged)`);
    signed.push({ name, bytes, deviceId, seq: Number(seqText) });
  }
  for (const item of signed) logs.push({ name: item.name, ...decodeCommit(item.name, item.bytes, signers.get(item.deviceId), workspaceId, item.seq, keys) });
  if (!logs.length) bad('the folder holds no commits');
  const view = replay(logs);
  for (const c of view.ordered) {
    const op = c.rotation;
    if (op && (!keys.has(op.epoch) || hex(hash32(enc.encode('neuron-epoch-check-v1'), keys.get(op.epoch))) !== op.check)) bad(`the key for epoch ${op.epoch} does not match its signed rotation`);
  }
  if (view.epoch !== epochs.at(-1)) bad('the recovery envelopes do not match the signed rotations');
  for (const [deviceId, entry] of view.registry) if (signers.has(deviceId) && signers.get(deviceId) !== entry.signPub) bad(`devices/${deviceId}.json differs from its signed registration`);

  const { files, refused } = plan(view, options.history);
  for (const f of files) readContent(store, keys, f.version); // verify everything before writing anything
  const out = prepareOut(options.out);
  fs.mkdirSync(out, { recursive: true });
  let bytes = 0;
  for (const f of files) {
    const data = readContent(store, keys, f.version);
    try { writeInside(out, f.path, data); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      f.path = renamed(f.path, f.version, 'name collision');
      writeInside(out, f.path, data);
    }
    bytes += data.length;
  }
  const current = files.filter((f) => !f.path.startsWith('.neuron-history/')).length;
  console.log(`Verified ${logs.length} signed commits from ${signers.size} devices (epochs 1-${view.epoch}).`);
  console.log(`Wrote ${current} files${options.history ? ` and ${files.length - current} history versions` : ''} (${bytes} bytes) to ${out}.`);
  for (const line of refused) console.log(`Unsafe name kept under a safe one: ${line}`);
}

try {
  run(parseArgs(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  console.error(error.message);
  process.exitCode = EXIT[error.kind];
}

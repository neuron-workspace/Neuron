// The object directory: one file per object at its name. Write-once like
// src/main/sync/folder-store.ts: the body streams to a temp file (exclusive
// create), is fsynced, then hard-linked to its name, which fails if the name
// exists. Nothing is ever overwritten. Usage (bytes, count) is counted once at
// start and kept up to date, so the quota check never walks the tree.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { GRAMMAR_DIR, validName } from './names.mjs';

const TEMP = '.incoming-';
export class LimitError extends Error { constructor(kind) { super(kind); this.kind = kind; } }

export function createObjects({ objectsDir, maxObjectBytes, quotaBytes, quotaObjects, shared = false }) {
  fs.mkdirSync(objectsDir, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(objectsDir);
  for (const entry of fs.readdirSync(root)) if (entry.startsWith(TEMP)) fs.rmSync(path.join(root, entry), { force: true });
  const usage = { bytes: 0, count: 0 };
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;

  function objectDirectory(dir, create) {
    if (dir !== root) {
      if (!objectDirectory(path.dirname(dir), create)) return false;
      if (create) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
    }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || path.relative(dir, fs.realpathSync(dir)) !== '') {
      throw new Error('object parent is not a plain directory');
    }
    return true;
  }

  function fileOf(name, create = false) {
    if (!validName(name)) throw new Error('invalid object name');
    const file = path.resolve(root, name);
    if (!file.startsWith(rootPrefix)) throw new Error('object path escapes the store');
    return objectDirectory(path.dirname(file), create) ? file : null;
  }

  /** Valid names under `prefix`, descending only through protocol directories and never through links. */
  function walk(prefix, visit) {
    const go = (dir, rel) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      for (const entry of entries) {
        const name = rel + entry.name;
        if (entry.isDirectory()) {
          if (GRAMMAR_DIR.test(name) && (prefix.startsWith(`${name}/`) || `${name}/`.startsWith(prefix))) go(path.join(dir, entry.name), `${name}/`);
        } else if (entry.isFile() && name.startsWith(prefix) && validName(name)) visit(name, path.join(dir, entry.name));
      }
    };
    go(root, '');
  }
  // `shared`: another writer (a peer's own engine) adds objects too, so usage is recounted, at most every 5 s.
  let counted = 0;
  function recount() {
    let count = 0, bytes = 0;
    walk('', (_name, full) => { count++; bytes += fs.lstatSync(full, { throwIfNoEntry: false })?.size ?? 0; });
    usage.count = count; usage.bytes = bytes; counted = Date.now();
  }
  recount();

  function list(prefix, after, limit) {
    const names = [];
    walk(prefix, (name) => { if (!after || name > after) names.push(name); });
    names.sort();
    const page = names.slice(0, limit);
    return { names: page, next: names.length > page.length ? page.at(-1) : null };
  }

  /** Stream a body into a fresh temp file, hashing it; limits apply chunk by chunk. */
  async function receive(stream) {
    const temp = path.join(root, `${TEMP}${randomBytes(16).toString('hex')}`);
    const handle = await fs.promises.open(temp, 'wx', 0o600);
    const hash = createHash('sha256');
    let size = 0, closed = false, overQuota = false;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxObjectBytes) throw new LimitError('size');
        // Over quota: stop storing but read the rest (at most the cap), so the client gets the 413.
        if (overQuota || usage.bytes + size > quotaBytes) {
          if (!overQuota) { overQuota = true; await handle.close(); closed = true; fs.rmSync(temp, { force: true }); }
          continue;
        }
        hash.update(chunk);
        await handle.write(chunk);
      }
      if (overQuota) throw new LimitError('quota');
      await handle.sync();
      await handle.close(); closed = true;
      return { temp, size, digest: hash.digest('hex') };
    } catch (e) {
      if (!closed) await handle.close().catch(() => {});
      fs.rmSync(temp, { force: true });
      throw e;
    }
  }

  /** Publish a received temp file under `name`: 'created', 'exists' or 'quota'. The temp is always removed. */
  function commit(received, name) {
    try {
      if (shared && Date.now() - counted > 5000) recount();
      const atQuota = usage.count + 1 > quotaObjects || usage.bytes + received.size > quotaBytes;
      const file = fileOf(name, !atQuota);
      if (!file) return 'quota';
      if (atQuota) return fs.lstatSync(file, { throwIfNoEntry: false }) ? 'exists' : 'quota';
      try { fs.linkSync(received.temp, file); } catch (e) { if (e.code === 'EEXIST') return 'exists'; throw e; }
      usage.count++; usage.bytes += received.size;
      if (process.platform !== 'win32') {
        const fd = fs.openSync(path.dirname(file), 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      return 'created';
    } finally { fs.rmSync(received.temp, { force: true }); }
  }

  const discard = (received) => fs.rmSync(received.temp, { force: true });

  /** An open descriptor and size, or null. Refuses links. */
  function open(name) {
    const file = fileOf(name);
    if (!file) return null;
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    try {
      const stat = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || !named.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || !objectDirectory(path.dirname(file), false)) {
        throw new Error('object is not a plain file');
      }
      return { fd, size: Number(stat.size) };
    } catch (e) { fs.closeSync(fd); if (e.code === 'ENOENT') return null; throw e; }
  }

  function remove(name) {
    const file = fileOf(name);
    if (!file) return false;
    let size;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) throw new Error('object is not a plain file');
      size = stat.size;
      fs.unlinkSync(file);
    } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    usage.count = Math.max(0, usage.count - 1); usage.bytes = Math.max(0, usage.bytes - size);
    return true;
  }

  return { root, usage, list, receive, commit, discard, open, remove };
}

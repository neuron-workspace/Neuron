var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// <stdin>
var stdin_exports = {};
__export(stdin_exports, {
  DEFAULT_JOURNAL_LIMITS: () => DEFAULT_JOURNAL_LIMITS,
  IGNORE_FILE: () => IGNORE_FILE,
  RENAME_ATTEMPTS: () => RENAME_ATTEMPTS,
  RENAME_RETRY_CODES: () => RENAME_RETRY_CODES,
  SAVE_CONFLICT: () => SAVE_CONFLICT,
  SCHEDULE: () => SCHEDULE,
  SyncHost: () => SyncHost,
  WriteJournal: () => WriteJournal,
  capturePreImage: () => capturePreImage,
  configureWriteJournal: () => configureWriteJournal,
  createSaveQueue: () => createSaveQueue,
  createWorkspaceIO: () => createWorkspaceIO,
  isOutsideChange: () => isOutsideChange,
  listJournalEntries: () => listJournalEntries,
  parseIgnore: () => parseIgnore,
  restoreJournalEntry: () => restoreJournalEntry,
  saveConflict: () => saveConflict,
  saveKey: () => saveKey,
  textHash: () => textHash,
  writeAtomically: () => writeAtomically
});
module.exports = __toCommonJS(stdin_exports);

// src/main/sync/host.ts
var import_node_crypto2 = require("node:crypto");
var path4 = __toESM(require("node:path"));

// src/main/secret-storage.ts
var NO_KEYCHAIN_ERROR = "No system keychain is available, so Neuron can't store keys safely on this computer.";
function noKeychainError(platform) {
  return platform === "linux" ? `${NO_KEYCHAIN_ERROR} Install and unlock GNOME Keyring or KWallet, then restart Neuron.` : NO_KEYCHAIN_ERROR;
}
function encodeSecret(value, codec) {
  if (!codec.available) throw new Error(noKeychainError(process.platform));
  return { v: 1, enc: codec.encrypt(value).toString("base64") };
}
function decodeSecret(value, codec) {
  if (typeof value === "string") return value || null;
  if (!value || typeof value !== "object" || !codec.available) return null;
  const stored = value;
  if (stored.v !== 1 || typeof stored.enc !== "string" || !stored.enc) return null;
  try {
    return codec.decrypt(Buffer.from(stored.enc, "base64")) || null;
  } catch {
    return null;
  }
}

// src/main/sync/state-store.ts
var fs3 = __toESM(require("node:fs"));
var path3 = __toESM(require("node:path"));
var import_node_crypto = require("node:crypto");

// src/main/sync/types.ts
var SyncError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "SyncError";
  }
  code;
};

// src/main/safe-fs.ts
var fs2 = __toESM(require("fs"));
var path2 = __toESM(require("path"));
var import_crypto = require("crypto");

// src/main/repoPath.ts
var path = __toESM(require("node:path"));
var fs = __toESM(require("node:fs"));
function hasGitSegment(relativePath) {
  return relativePath.split(/[\\/]/).some((segment) => segment.split(":")[0].replace(/[. ]+$/, "").toLowerCase() === ".git");
}
function hasUnsafeSegment(relativePath, windows = process.platform === "win32") {
  return relativePath.split(/[\\/]/).some((segment) => segment === ".." || windows && (segment !== "." && /[. ]$/.test(segment) || segment.includes(":") || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)));
}
function resolveInside(root, relativePath, pathApi = path) {
  if (typeof relativePath !== "string" || relativePath.includes("\0") || /^[\\/]/.test(relativePath) || pathApi.isAbsolute(relativePath) || hasGitSegment(relativePath) || hasUnsafeSegment(relativePath, pathApi.sep === "\\")) return null;
  const full = pathApi.resolve(root, relativePath);
  const rel = pathApi.relative(pathApi.resolve(root), full);
  if (rel === "" || rel === ".." || rel.startsWith(".." + pathApi.sep) || pathApi.isAbsolute(rel)) return null;
  if (hasGitSegment(rel)) return null;
  return full;
}
function realpathInside(root, full) {
  try {
    let ancestor = full;
    while (true) {
      try {
        fs.lstatSync(ancestor);
        break;
      } catch (error) {
        if (error.code !== "ENOENT") return false;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
    }
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(ancestor));
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel) && !hasGitSegment(rel);
  } catch {
    return false;
  }
}

// src/main/safe-fs.ts
var testHook;
function refusal() {
  throw Object.assign(new Error("Unsafe file path: changed identity or link outside the workspace."), { code: "EUNSAFEPATH" });
}
function inside(root, file) {
  const rel = path2.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path2.sep) && !path2.isAbsolute(rel) && !hasGitSegment(rel);
}
var same = (a, b) => a.dev === b.dev && a.ino === b.ino;
var errorCode = (error) => error.code;
function baseCandidates(root, realRoot, file) {
  if (inside(root, file)) return { base: root, ancestors: [] };
  if (inside(realRoot, file)) return { base: realRoot, ancestors: [] };
  const ancestors = [];
  for (let dir = path2.dirname(file); ; dir = path2.dirname(dir)) {
    ancestors.unshift(dir);
    if (path2.dirname(dir) === dir) return { ancestors };
  }
}
var isRealRoot = (realRoot, real) => path2.relative(realRoot, real) === "";
function segmentsOf(base, file) {
  const rel = path2.relative(base, file);
  if (hasUnsafeSegment(rel) || hasGitSegment(rel)) refusal();
  const list = [base];
  for (const part of rel.split(path2.sep).filter(Boolean)) list.push(path2.join(list[list.length - 1], part));
  return list;
}
function segmentsOfSync(root, realRoot, file) {
  const { base, ancestors } = baseCandidates(root, realRoot, file);
  if (base) return segmentsOf(base, file);
  for (const dir of ancestors) {
    let real;
    try {
      real = fs2.realpathSync.native(dir);
    } catch {
      continue;
    }
    if (isRealRoot(realRoot, real)) return segmentsOf(dir, file);
  }
  return refusal();
}
async function segmentsOfAsync(root, realRoot, file) {
  const { base, ancestors } = baseCandidates(root, realRoot, file);
  if (base) return segmentsOf(base, file);
  for (const dir of ancestors) {
    let real;
    try {
      real = await fs2.promises.realpath(dir);
    } catch {
      continue;
    }
    if (isRealRoot(realRoot, real)) return segmentsOf(dir, file);
  }
  return refusal();
}
function accept(index, count, stat) {
  if (index === 0 ? !stat.isDirectory() : stat.isSymbolicLink() || index < count - 1 && !stat.isDirectory()) refusal();
}
function snapshotSync(root, file, missing) {
  root = path2.resolve(root);
  file = path2.resolve(file);
  const realRoot = fs2.realpathSync.native(root);
  const list = segmentsOfSync(root, realRoot, file);
  const chain = /* @__PURE__ */ new Map();
  for (let i = 0; i < list.length; i++) {
    let stat;
    try {
      stat = i === 0 ? fs2.statSync(list[i], { bigint: true }) : fs2.lstatSync(list[i], { bigint: true });
    } catch (error) {
      if (missing && i > 0 && errorCode(error) === "ENOENT") break;
      throw error;
    }
    accept(i, list.length, stat);
    chain.set(list[i], stat);
  }
  if (!inside(realRoot, fs2.realpathSync.native([...chain.keys()].pop()))) refusal();
  return { realRoot, chain, final: chain.get(list[list.length - 1]) };
}
async function snapshot(root, file, missing) {
  root = path2.resolve(root);
  file = path2.resolve(file);
  const realRoot = await fs2.promises.realpath(root);
  const list = await segmentsOfAsync(root, realRoot, file);
  const chain = /* @__PURE__ */ new Map();
  for (let i = 0; i < list.length; i++) {
    let stat;
    try {
      stat = i === 0 ? await fs2.promises.stat(list[i], { bigint: true }) : await fs2.promises.lstat(list[i], { bigint: true });
    } catch (error) {
      if (missing && i > 0 && errorCode(error) === "ENOENT") break;
      throw error;
    }
    accept(i, list.length, stat);
    chain.set(list[i], stat);
  }
  if (!inside(realRoot, await fs2.promises.realpath([...chain.keys()].pop()))) refusal();
  return { realRoot, chain, final: chain.get(list[list.length - 1]) };
}
function compare(before, after) {
  if (path2.relative(before.realRoot, after.realRoot) !== "") refusal();
  for (const [segment, stat] of before.chain) {
    const current = after.chain.get(segment);
    if (!current || !same(stat, current)) refusal();
  }
  return after;
}
var recheckSync = (root, file, before, missing = false) => compare(before, snapshotSync(root, file, missing));
var recheck = async (root, file, before, missing = false) => compare(before, await snapshot(root, file, missing));
function checkSafePath(root, file, missing = false) {
  snapshotSync(root, file, missing);
}
var noFollow = process.platform === "win32" ? 0 : fs2.constants.O_NOFOLLOW ?? 0;
var flags = (mode) => noFollow | (fs2.constants.O_NONBLOCK ?? 0) | (mode === "read" ? fs2.constants.O_RDONLY : mode === "create" ? fs2.constants.O_RDWR | fs2.constants.O_CREAT | fs2.constants.O_EXCL : fs2.constants.O_RDWR);
function verifyHandle(before, after, handleStat) {
  compare(before, after);
  if (!handleStat.isFile() || !after.final || !same(handleStat, after.final)) refusal();
}
async function openSafe(root, file, mode = "read") {
  const before = await snapshot(root, file, mode === "create");
  testHook?.("before-open", file);
  if (mode === "create") await recheck(root, file, before, true);
  const handle = await fs2.promises.open(file, flags(mode), 438);
  try {
    testHook?.("after-open", file);
    const stat = await handle.stat({ bigint: true });
    verifyHandle(before, await snapshot(root, file, false), stat);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
function openSafeSync(root, file, mode = "read") {
  const before = snapshotSync(root, file, mode === "create");
  testHook?.("before-open", file);
  if (mode === "create") recheckSync(root, file, before, true);
  const fd = fs2.openSync(file, flags(mode), 438);
  try {
    testHook?.("after-open", file);
    verifyHandle(before, snapshotSync(root, file, false), fs2.fstatSync(fd, { bigint: true }));
    return fd;
  } catch (error) {
    fs2.closeSync(fd);
    throw error;
  }
}
function readSafeSync(root, file, limit = Infinity) {
  const fd = openSafeSync(root, file);
  try {
    if (fs2.fstatSync(fd).size > limit) throw new Error("File exceeds the read limit.");
    return fs2.readFileSync(fd);
  } finally {
    fs2.closeSync(fd);
  }
}
function mkdirSafeSync(root, directory) {
  const before = snapshotSync(root, directory, true);
  fs2.mkdirSync(directory, { recursive: true });
  recheckSync(root, directory, before);
}
function unlinkSafeSync(root, file) {
  const before = snapshotSync(root, file, false);
  testHook?.("before-path-check", file);
  recheckSync(root, file, before);
  testHook?.("after-path-check", file);
  fs2.unlinkSync(file);
}
async function trashSafe(root, file, trash) {
  const before = await snapshot(root, file, false);
  testHook?.("before-path-check", file);
  await recheck(root, file, before);
  testHook?.("after-path-check", file);
  await trash(file);
}
function verifyRename(root, to, source) {
  testHook?.("after-rename", to);
  try {
    const destination = snapshotSync(root, to, false);
    if (path2.relative(source.realRoot, destination.realRoot) !== "" || !destination.final || !same(source.final, destination.final)) refusal();
  } catch (error) {
    const failure = new Error(`Rename completed but destination verification FAILED for ${to}; inspect the workspace before continuing.`, { cause: error });
    console.error(failure.message, error instanceof Error ? error.message : error);
    throw Object.assign(failure, { code: "EUNSAFERENAME" });
  }
}
async function renameSafe(root, from, to) {
  const source = await snapshot(root, from, false);
  const target = await snapshot(root, to, true);
  testHook?.("before-path-check", to);
  compare(source, await snapshot(root, from, false));
  compare(target, await snapshot(root, to, true));
  testHook?.("after-path-check", to);
  await fs2.promises.rename(from, to);
  verifyRename(root, to, source);
}
function renameSafeSync(root, from, to) {
  const source = snapshotSync(root, from, false);
  const target = snapshotSync(root, to, true);
  testHook?.("before-path-check", to);
  recheckSync(root, from, source);
  recheckSync(root, to, target, true);
  testHook?.("after-path-check", to);
  fs2.renameSync(from, to);
  verifyRename(root, to, source);
}
function writeSafeAtomicSync(root, file, bytes) {
  checkSafePath(root, file, true);
  mkdirSafeSync(root, path2.dirname(file));
  const tmp = `${file}.${(0, import_crypto.randomBytes)(8).toString("hex")}.tmp`;
  let pending = false;
  try {
    const fd = openSafeSync(root, tmp, "create");
    pending = true;
    try {
      fs2.writeFileSync(fd, bytes);
      fs2.fsyncSync(fd);
    } finally {
      fs2.closeSync(fd);
    }
    renameSafeSync(root, tmp, file);
    pending = false;
  } finally {
    if (pending) try {
      unlinkSafeSync(root, tmp);
    } catch {
    }
  }
}

// src/main/sync/state-store.ts
function writePrivate(file, value) {
  fs3.mkdirSync(path3.dirname(file), { recursive: true, mode: 448 });
  const temp = `${file}.${(0, import_node_crypto.randomUUID)()}.tmp`;
  const fd = fs3.openSync(temp, "wx", 384);
  try {
    fs3.writeFileSync(fd, JSON.stringify(value));
    fs3.fsyncSync(fd);
  } finally {
    fs3.closeSync(fd);
  }
  try {
    fs3.renameSync(temp, file);
  } catch (error) {
    fs3.rmSync(temp, { force: true });
    throw error;
  }
}
function readPrivate(file) {
  try {
    const fd = fs3.openSync(file, fs3.constants.O_RDONLY | (fs3.constants.O_NOFOLLOW ?? 0));
    try {
      if (fs3.fstatSync(fd).size > 64 * 1024) throw new SyncError("state", "Sync key file is too large");
      return JSON.parse(fs3.readFileSync(fd, "utf8"));
    } finally {
      fs3.closeSync(fd);
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyncError) throw error;
    throw new SyncError("state", `Sync key file is unreadable: ${path3.basename(file)}`);
  }
}
var StateStore = class _StateStore {
  constructor(directory) {
    this.directory = directory;
    this.file = path3.join(directory, "state.json");
  }
  directory;
  file;
  static maxBytes = 128 * 1024 * 1024;
  guard() {
    let current = path3.resolve(this.directory);
    while (true) {
      try {
        if (fs3.lstatSync(current).isSymbolicLink()) throw new SyncError("state", "Sync state cannot use symlinks");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const parent = path3.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    try {
      if (fs3.lstatSync(this.file).isSymbolicLink()) throw new SyncError("state", "Sync state cannot use symlinks");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  async read(schema) {
    this.guard();
    let fd;
    try {
      fd = openSafeSync(this.directory, this.file, "read");
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
    try {
      const stat = fs3.fstatSync(fd);
      if (!stat.isFile() || stat.size > _StateStore.maxBytes) throw new Error("state exceeds its size limit");
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = fs3.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!n) throw new Error("truncated state");
        offset += n;
      }
      if (fs3.fstatSync(fd).size !== stat.size) throw new Error("state changed during read");
      return schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch (e) {
      throw new SyncError("state", `Sync state is corrupt; restore it before syncing: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      fs3.closeSync(fd);
    }
  }
  async write(value, schema) {
    const bytes = Buffer.from(JSON.stringify(schema.parse(value)), "utf8");
    if (bytes.length > _StateStore.maxBytes) throw new SyncError("state", "Sync state exceeds 128 MiB; sync stopped without resetting it");
    this.guard();
    fs3.mkdirSync(this.directory, { recursive: true, mode: 448 });
    this.guard();
    const temp = path3.join(this.directory, `.state-${(0, import_node_crypto.randomUUID)()}.tmp`);
    try {
      const fd = openSafeSync(this.directory, temp, "create");
      try {
        fs3.writeFileSync(fd, bytes);
        fs3.fsyncSync(fd);
      } finally {
        fs3.closeSync(fd);
      }
      this.guard();
      fs3.renameSync(temp, this.file);
      if (process.platform !== "win32") {
        const dir = fs3.openSync(this.directory, "r");
        try {
          fs3.fsyncSync(dir);
        } finally {
          fs3.closeSync(dir);
        }
      }
    } finally {
      try {
        fs3.unlinkSync(temp);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
  }
};

// src/main/sync/host.ts
var SCHEDULE = { quietMs: 3e4, maxDelayMs: 5 * 6e4, rescanMs: 10 * 6e4 };
var isHex = (v, chars) => typeof v === "string" && new RegExp(`^[0-9a-f]{${chars}}$`).test(v);
var open = (secret, codec) => {
  const value = decodeSecret(secret, codec);
  if (value === null || typeof secret === "string") throw new SyncError("state", "A sync key could not be opened with this computer's keychain");
  return value;
};
var SyncHost = class _SyncHost {
  constructor(deps) {
    this.deps = deps;
    if (deps.warning) this.status.warning = deps.warning;
  }
  deps;
  worker = null;
  nextId = 1;
  calls = /* @__PURE__ */ new Map();
  status = { state: "starting" };
  inFlight = null;
  queued = null;
  quiet = null;
  rescan = null;
  firstTouch = null;
  stopped = false;
  /** What open needs; re-sent to a worker that was started after a crash. */
  openArgs = null;
  opened = null;
  get dir() {
    return path4.join(this.deps.userData, "sync");
  }
  timers() {
    return this.deps.timers ?? globalThis;
  }
  now() {
    return (this.deps.now ?? Date.now)();
  }
  spawn() {
    if (this.worker) return this.worker;
    const worker = this.deps.spawn();
    this.worker = worker;
    worker.port.onMessage((raw) => void this.receive(raw));
    worker.onExit(() => {
      if (this.worker === worker) this.worker = null;
      for (const [id, call] of this.calls) if (call.worker === worker) {
        this.calls.delete(id);
        call.reject(new SyncError("wait", "The sync process stopped"));
      }
    });
    return worker;
  }
  async receive(message) {
    if (message?.kind === "result") {
      const call = this.calls.get(message.id);
      if (!call) return;
      this.calls.delete(message.id);
      if (message.ok) call.resolve(message.value);
      else call.reject(new Error(message.error ?? "Sync failed"));
      return;
    }
    if (message?.kind !== "io") return;
    const reply = (m) => this.worker?.port.postMessage({ kind: "io-result", id: message.id, ...m });
    const ops = {
      list: () => this.deps.io.list(),
      read: (p, max) => this.deps.io.read(p, max),
      write: (p, bytes, label) => this.deps.io.write(p, bytes, label),
      remove: (p) => this.deps.io.remove(p)
    };
    if (!Object.hasOwn(ops, message.op) || !Array.isArray(message.args)) {
      reply({ ok: false, error: "Unknown workspace operation", code: "name" });
      return;
    }
    try {
      reply({ ok: true, value: await ops[message.op](...message.args) });
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error), code: error instanceof SyncError ? error.code : "wait" });
    }
  }
  call(method, args = {}) {
    const worker = this.spawn();
    const id = this.nextId++;
    return new Promise((resolve5, reject) => {
      this.calls.set(id, { worker, resolve: resolve5, reject });
      worker.port.postMessage({ kind: "call", id, method, args });
    });
  }
  /** This installation's device keys, created once and wrapped by the OS keychain. */
  async device() {
    const file = path4.join(this.dir, "device.json");
    const saved = readPrivate(file);
    if (saved) {
      if (saved.v !== 1 || !isHex(saved.deviceId, 32) || !isHex(saved.boxPub, 64) || !isHex(saved.signPub, 64)) throw new SyncError("state", "Sync device file is damaged");
      return { deviceId: saved.deviceId, boxPub: saved.boxPub, signPub: saved.signPub, boxPriv: open(saved.boxPriv, this.deps.codec), signPriv: open(saved.signPriv, this.deps.codec) };
    }
    if (!this.deps.codec.available) throw new SyncError("state", noKeychainError(process.platform));
    const fresh = await this.call("new-device");
    writePrivate(file, {
      v: 1,
      deviceId: fresh.deviceId,
      boxPub: fresh.boxPub,
      signPub: fresh.signPub,
      boxPriv: encodeSecret(fresh.boxPriv, this.deps.codec),
      signPriv: encodeSecret(fresh.signPriv, this.deps.codec)
    });
    return fresh;
  }
  /**
   * keys.json: the epoch keys in use, and at most one `pending` key -- made for a
   * removal that has not been published yet. The pending key is never given to
   * the worker as a key in use: a removal that failed must not leave this device
   * holding a key for an epoch another device may later rotate to.
   */
  saveKeys(workspaceId, keys, pending = this.loadKeyFile(workspaceId)?.pending ?? null) {
    if (!isHex(workspaceId, 32)) throw new SyncError("state", "Invalid workspace id");
    const newest = Math.max(0, ...keys.map(([e]) => e));
    const keep = pending && pending[0] > newest ? pending : null;
    writePrivate(path4.join(this.dir, workspaceId, "keys.json"), {
      v: 1,
      workspaceId,
      keys: keys.map(([e, k]) => [e, encodeSecret(k, this.deps.codec)]),
      ...keep ? { pending: [keep[0], encodeSecret(keep[1], this.deps.codec)] } : {}
    });
  }
  loadKeyFile(workspaceId) {
    const saved = readPrivate(path4.join(this.dir, workspaceId, "keys.json"));
    if (!saved) return null;
    if (saved.v !== 1 || saved.workspaceId !== workspaceId || !Array.isArray(saved.keys)) throw new SyncError("state", "Sync key file is damaged");
    const entry = ([e, k]) => {
      if (!Number.isInteger(e) || e < 1) throw new SyncError("state", "Sync key file is damaged");
      const hex = open(k, this.deps.codec);
      if (!isHex(hex, 64)) throw new SyncError("state", "Sync key file is damaged");
      return [e, hex];
    };
    return { keys: saved.keys.map(entry), pending: Array.isArray(saved.pending) ? entry(saved.pending) : null };
  }
  loadKeys(workspaceId) {
    const file = this.loadKeyFile(workspaceId);
    if (!file || !file.keys.length) throw new SyncError("state", "This workspace's sync keys are missing on this computer");
    return file.keys;
  }
  /** Start syncing this workspace to an empty folder. The recovery key is returned once, for the caller to show. */
  async create(store, label) {
    const device = await this.device();
    const made = await this.call("create", { storePath: store, device, label });
    this.saveKeys(made.workspaceId, made.keys);
    return { config: { workspaceId: made.workspaceId, store, label }, recoveryKey: made.recoveryKey };
  }
  /** Join a sync folder another device created, with its recovery key. */
  async join(store, recoveryKey, label) {
    const device = await this.device();
    const joined = await this.call("join", { storePath: store, device, recoveryKey, label });
    this.saveKeys(joined.workspaceId, joined.keys);
    return { workspaceId: joined.workspaceId, store, label };
  }
  // --- pairing (design §2.3). Nonces stay here in main between calls, so a
  // restarted worker cannot lose or leak them; the worker itself is stateless.
  newPairing = null;
  /** A join request that nobody answers is withdrawn after this long. */
  static PAIRING_TIMEOUT_MS = 10 * 6e4;
  addPairings = /* @__PURE__ */ new Map();
  /** This device asks to join a sync folder another device already uses. */
  async pairNewStart(store, label) {
    const device = await this.device();
    const sid = (0, import_node_crypto2.randomBytes)(16).toString("hex"), nonce = (0, import_node_crypto2.randomBytes)(32).toString("hex");
    await this.call("pair-hello", { storePath: store, device, label, sid, nonce });
    this.newPairing = { store, label, sid, nonce, confirmed: false, started: this.now() };
  }
  /** Where the join stands; once added, the keys are saved and the config comes back. */
  async pairNewPoll() {
    const p = this.newPairing;
    if (!p) return { state: "cancelled" };
    if (this.now() - p.started > _SyncHost.PAIRING_TIMEOUT_MS) {
      await this.pairNewCancel();
      return { state: "cancelled" };
    }
    const step = await this.call(
      "pair-new-step",
      { storePath: p.store, device: await this.device(), sid: p.sid, nonce: p.nonce, confirmed: p.confirmed }
    );
    if (step.state === "cancelled") this.newPairing = null;
    if (step.state !== "added") return { state: step.state, code: step.code };
    this.saveKeys(step.workspaceId, step.keys);
    this.newPairing = null;
    return { state: "added", config: { workspaceId: step.workspaceId, store: p.store, label: p.label } };
  }
  /** The person saw the same code on both screens. */
  pairNewConfirm() {
    if (this.newPairing) this.newPairing.confirmed = true;
  }
  async pairNewCancel() {
    const p = this.newPairing;
    this.newPairing = null;
    if (p) await this.call("pair-cancel", { storePath: p.store, sid: p.sid });
  }
  /** Devices asking to join through this workspace's sync folder. */
  async pairRequests() {
    await this.ensureOpen();
    return this.call("pair-requests");
  }
  async pairAddAccept(sid) {
    await this.ensureOpen();
    const nonce = this.addPairings.get(sid) ?? (0, import_node_crypto2.randomBytes)(32).toString("hex");
    await this.call("pair-accept", { sid, nonce });
    this.addPairings.set(sid, nonce);
  }
  async pairAddPoll(sid) {
    const nonce = this.addPairings.get(sid);
    if (!nonce) throw new SyncError("state", "Start pairing with that device first");
    await this.ensureOpen();
    return this.call("pair-add-step", { sid, nonce });
  }
  /** The person saw the same code on both screens: add the device, then sync. */
  async pairAddApprove(sid) {
    const nonce = this.addPairings.get(sid);
    if (!nonce) throw new SyncError("state", "Start pairing with that device first");
    await this.ensureOpen();
    await this.exclusive(() => this.call("pair-approve", { sid, nonce }));
    this.addPairings.delete(sid);
    void this.pass();
  }
  async pairAddCancel(sid) {
    this.addPairings.delete(sid);
    await this.ensureOpen();
    await this.call("pair-cancel", { sid });
  }
  /** Epoch keys learnt after a rotation: into keys.json, and into what a restarted worker is opened with. */
  keepKeys(found) {
    const args = this.openArgs;
    if (!args) return;
    const merged = new Map(args.keys);
    for (const [epoch, key] of found) merged.set(epoch, key);
    args.keys = [...merged].sort((x, y) => x[0] - y[0]);
    this.saveKeys(args.workspaceId, args.keys);
  }
  /** The workspace's devices, from the verified registry. */
  async devices() {
    return this.exclusive(async () => {
      await this.ensureOpen();
      return this.call("devices");
    });
  }
  /**
   * Remove a device and rotate the key (owner option (a): the recovery key is typed).
   * The new key is saved here before the worker writes any envelope, and reused if a
   * crash interrupted an earlier attempt: envelopes are write-once.
   */
  async removeDevice(deviceId, recoveryKey) {
    await this.exclusive(async () => {
      await this.ensureOpen();
      const args = this.openArgs;
      const { epoch } = await this.call("devices");
      const target = epoch + 1;
      const pending = this.loadKeyFile(args.workspaceId)?.pending;
      let key = pending && pending[0] === target ? pending[1] : void 0;
      if (!key) {
        key = await this.call("new-key");
        this.keepKeys([[target, key]]);
      }
      await this.call("remove-device", { deviceId, recoveryKey, epoch: target, key });
      this.keepKeys([[target, key]]);
    });
    void this.pass();
  }
  /** Open the engine for a configured workspace and run the first pass. */
  async start(config) {
    const args = {
      storePath: config.store,
      stateDir: path4.join(this.dir, config.workspaceId),
      workspaceId: config.workspaceId,
      device: await this.device(),
      keys: this.loadKeys(config.workspaceId),
      label: config.label
    };
    this.openArgs = args;
    await this.ensureOpen();
    this.stopped = false;
    void this.pass();
  }
  /** The watcher saw a change: pass once things go quiet, but not later than maxDelayMs. */
  touch() {
    if (this.stopped) return;
    const t = this.timers();
    this.firstTouch ??= this.now();
    if (this.quiet) t.clearTimeout(this.quiet);
    const wait2 = Math.max(0, Math.min(SCHEDULE.quietMs, this.firstTouch + SCHEDULE.maxDelayMs - this.now()));
    this.quiet = t.setTimeout(() => {
      this.quiet = null;
      void this.pass();
    }, wait2);
  }
  /** One pass now. Asked for while one runs, it runs once right after, and resolves with that one. */
  pass() {
    if (this.stopped) return Promise.resolve(this.status);
    if (this.inFlight) return this.queued ??= this.inFlight.then(() => {
      this.queued = null;
      return this.pass();
    });
    this.inFlight = this.exclusive(() => this.run()).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
  async run() {
    this.firstTouch = null;
    this.setStatus({ state: "syncing" });
    try {
      await this.ensureOpen();
      const { report, newKeys } = await this.call("sync", { ignore: await this.deps.readIgnore() });
      if (newKeys.length) this.keepKeys(newKeys);
      this.setStatus({ state: report.status === "synced" ? "idle" : report.status, reason: report.reason, report, lastPass: this.now() });
    } catch (error) {
      this.setStatus({ state: "paused", reason: error instanceof Error ? error.message : String(error), lastPass: this.now() });
    } finally {
      const t = this.timers();
      if (this.rescan) t.clearTimeout(this.rescan);
      if (!this.stopped) this.rescan = t.setTimeout(() => void this.pass(), SCHEDULE.rescanMs);
    }
    return this.status;
  }
  async approve(token) {
    await this.exclusive(async () => {
      await this.ensureOpen();
      await this.call("approve", { token });
    });
    void this.pass();
  }
  async clearAlarm() {
    await this.exclusive(async () => {
      await this.ensureOpen();
      await this.call("clear-alarm");
    });
    void this.pass();
  }
  /**
   * One engine operation at a time: a pass, an approval, an alarm reset or a device add.
   * The engine refuses to overlap them, and passes start on timers, so a click must wait its turn.
   */
  chain = Promise.resolve();
  exclusive(task) {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => void 0);
    return next;
  }
  /** The engine is open in the current worker: a worker started after a crash is opened again first. */
  async ensureOpen() {
    if (!this.openArgs) throw new SyncError("state", "Sync is not open");
    const worker = this.spawn();
    if (this.opened === worker) return;
    await this.call("open", this.openArgs);
    this.opened = worker;
  }
  current() {
    return this.status;
  }
  stop() {
    this.stopped = true;
    const t = this.timers();
    if (this.quiet) t.clearTimeout(this.quiet);
    if (this.rescan) t.clearTimeout(this.rescan);
    this.quiet = this.rescan = null;
    this.worker?.kill();
    this.worker = null;
    this.opened = null;
  }
  setStatus(next) {
    this.status = { ...next, ...this.deps.warning ? { warning: this.deps.warning } : {} };
    this.deps.onStatus?.(this.status);
  }
};

// src/main/sync/workspace-io.ts
var fs6 = __toESM(require("node:fs"));
var path7 = __toESM(require("node:path"));

// src/main/save-file.ts
var fs4 = __toESM(require("fs"));
var path5 = __toESM(require("path"));
var import_crypto2 = require("crypto");
function textHash(text) {
  return (0, import_crypto2.createHash)("sha256").update(text, "utf-8").digest("hex");
}
var SAVE_CONFLICT = "ESAVECONFLICT";
function saveConflict() {
  return Object.assign(new Error("The file changed outside Neuron."), { code: SAVE_CONFLICT });
}
function isOutsideChange(disk, base, ownLast) {
  if (disk === null) return false;
  const hash = textHash(disk);
  return hash !== base && hash !== ownLast;
}
function nodeSaveFs(root) {
  return {
    open: async (file, exclusive) => {
      try {
        return await openSafe(root, file, exclusive ? "create" : "write");
      } catch (error) {
        if (exclusive || error.code !== "ENOENT") throw error;
        return openSafe(root, file, "create");
      }
    },
    rename: (from, to) => renameSafe(root, from, to),
    unlink: async (file) => unlinkSafeSync(root, file),
    syncDirectory: async (directory) => {
      if (process.platform === "win32") return;
      checkSafePath(root, directory);
      let handle;
      try {
        handle = await fs4.promises.open(directory, fs4.constants.O_RDONLY | (fs4.constants.O_NOFOLLOW ?? 0));
        await handle.sync();
      } catch (error) {
        if (!["EINVAL", "EPERM"].includes(error.code ?? "")) throw error;
      } finally {
        await handle?.close();
      }
    }
  };
}
var RENAME_RETRY_CODES = ["EPERM", "EBUSY", "EACCES"];
var RENAME_ATTEMPTS = 6;
var wait = (ms) => new Promise((resolve5) => setTimeout(resolve5, ms));
async function writeAtomically(fullPath, content, tmp, options = {}, delay = wait) {
  const config = "open" in options ? { io: options } : options;
  const root = config.root ?? path5.dirname(path5.resolve(fullPath));
  const io = config.io ?? nodeSaveFs(root);
  if (!config.io && path5.dirname(path5.resolve(tmp)) !== path5.dirname(path5.resolve(fullPath))) throw new Error("Temporary file must be beside its destination.");
  const write = async (file, exclusive) => {
    const handle = await io.open(file, exclusive);
    try {
      if (!exclusive) await handle.truncate(0);
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  let created = false;
  try {
    const handle = await io.open(tmp, true);
    created = true;
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 1; ; attempt++) {
      await config.beforeReplace?.();
      try {
        await io.rename(tmp, fullPath);
      } catch (error) {
        if (!RENAME_RETRY_CODES.includes(error.code ?? "")) throw error;
        if (attempt >= RENAME_ATTEMPTS) {
          if (config.noInPlaceFallback) throw error;
          await config.beforeReplace?.();
          await write(fullPath, false);
          return;
        }
        await delay(15 * attempt);
        continue;
      }
      await io.syncDirectory(path5.dirname(fullPath));
      return;
    }
  } finally {
    if (created) await io.unlink(tmp).catch(() => void 0);
  }
}
function createSaveQueue() {
  const tails = /* @__PURE__ */ new Map();
  return function enqueue(key, task) {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(() => task());
    const tail = result.then(() => void 0, () => void 0);
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}
function saveKey(fullPath, platform = process.platform) {
  return platform === "win32" || platform === "darwin" ? fullPath.toLowerCase() : fullPath;
}

// src/main/workspace-walk.ts
var fs5 = __toESM(require("fs"));
var path6 = __toESM(require("path"));
var nodeFs = {
  readdirSync: (dir) => fs5.readdirSync(dir),
  lstatSync: (target) => fs5.lstatSync(target),
  statSync: (target) => fs5.statSync(target),
  realpathSync: (target) => fs5.realpathSync.native(target)
};
var ENTRY_LIMIT = 2e4;
function walkWorkspace(root, options = {}) {
  const io = options.fs ?? nodeFs;
  const limit = options.limit ?? Infinity;
  const result = { files: [], folders: [], info: {}, skipped: 0, truncated: false };
  let realRoot = root;
  try {
    realRoot = io.realpathSync(root);
  } catch {
  }
  const relative6 = (full) => path6.relative(root, full).replace(/\\/g, "/");
  const insideRoot = (full) => {
    const rel = path6.relative(realRoot, full);
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + path6.sep) && !path6.isAbsolute(rel);
  };
  const read = (dir) => {
    try {
      return io.readdirSync(dir);
    } catch {
      result.skipped++;
      return null;
    }
  };
  const rootItems = read(root);
  if (!rootItems) return result;
  const stack = [{ dir: root, items: rootItems, index: 0 }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.index >= top.items.length) {
      stack.pop();
      continue;
    }
    const item = top.items[top.index++];
    if (item.startsWith(".") && !(top.dir === root && item === ".neuron")) continue;
    if (item.endsWith(".tmp")) continue;
    const full = path6.join(top.dir, item);
    let stat;
    try {
      stat = io.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const target = io.realpathSync(full);
        if (!insideRoot(target)) continue;
        stat = io.statSync(target);
        if (!stat.isFile()) continue;
      }
    } catch {
      result.skipped++;
      continue;
    }
    if (result.files.length + result.folders.length >= limit) {
      result.truncated = true;
      break;
    }
    const rel = relative6(full);
    if (stat.isDirectory()) {
      result.folders.push(rel);
      const items = read(full);
      if (items) stack.push({ dir: full, items, index: 0 });
    } else if (stat.isFile()) {
      result.files.push(rel);
      result.info[rel] = { size: stat.size, modified: stat.mtimeMs };
    }
  }
  return result;
}

// src/main/sync/workspace-io.ts
var toPosix = (p) => p.split(path7.sep).join("/");
function createWorkspaceIO({ root, journal, queue, trash }) {
  const full = (relative6) => {
    const resolved = resolveInside(root, relative6);
    if (!resolved || !realpathInside(root, resolved)) throw new SyncError("name", "Path escapes the workspace");
    return resolved;
  };
  return {
    async list() {
      const walk = walkWorkspace(root, { limit: ENTRY_LIMIT + 1 });
      return walk.files.map((file) => {
        let symlink = false;
        try {
          symlink = fs6.lstatSync(path7.join(root, file)).isSymbolicLink();
        } catch {
        }
        const info = walk.info[file];
        return { path: toPosix(file), size: info?.size ?? 0, mtimeMs: info?.modified ?? 0, ...symlink ? { symlink } : {} };
      });
    },
    async read(relative6, maxBytes) {
      let handle;
      try {
        handle = await openSafe(root, full(relative6));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      try {
        const { size } = await handle.stat();
        if (size > maxBytes) throw new SyncError("size", "Workspace file exceeds its size limit");
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== size || (await handle.stat()).size !== size) throw new SyncError("wait", "Workspace file changed while it was read");
        return bytes;
      } finally {
        await handle.close();
      }
    },
    async write(relative6, bytes, deviceLabel) {
      const target = full(relative6);
      return queue(saveKey(target), async () => {
        mkdirSafeSync(root, path7.dirname(target));
        const result = await journal.writeUnattended(root, target, Buffer.from(bytes), deviceLabel);
        return { path: toPosix(path7.relative(root, result.path)), conflict: result.conflict };
      });
    },
    async remove(relative6) {
      const target = full(relative6);
      return queue(saveKey(target), async () => ({ success: (await journal.deleteUnattended(root, target, trash)).success }));
    }
  };
}

// src/main/sync/ignore.ts
var IGNORE_FILE = ".neuron/sync-ignore";
var MAX_BYTES = 64 * 1024;
var MAX_RULES = 1e3;
var MAX_PATTERN = 1024;
var MAX_WILDCARDS = 16;
function compile(line) {
  let p = line.replace(/\s+$/, "");
  if (!p || p.startsWith("#")) return null;
  const negate = p.startsWith("!");
  if (negate) p = p.slice(1);
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.replace(/\/+$/, "");
  const anchored = p.startsWith("/") || p.includes("/");
  p = p.replace(/^\/+/, "");
  if (!p || p.length > MAX_PATTERN || (p.match(/[*?]/g)?.length ?? 0) > MAX_WILDCARDS) return null;
  let body = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      const slashAfter = p[i + 2] === "/";
      body += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (c === "*") body += "[^/]*";
    else if (c === "?") body += "[^/]";
    else body += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const re = new RegExp(`${anchored ? "^" : "^(?:.*/)?"}${body}${dirOnly ? "/.*" : "(?:/.*)?"}$`, "i");
  return { negate, re, source: line.trim() };
}
function parseIgnore(text) {
  const bounded = text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text;
  const lines = bounded.split(/\r?\n/);
  const rules = [];
  let dropped = text.length > MAX_BYTES ? 1 : 0;
  for (const line of lines) {
    const rule = compile(line);
    if (!rule) {
      if (line.trim() && !line.trim().startsWith("#")) dropped++;
      continue;
    }
    if (rules.length >= MAX_RULES) {
      dropped++;
      continue;
    }
    rules.push(rule);
  }
  return {
    dropped,
    match(path9) {
      let hit = null;
      for (const rule of rules) if (rule.re.test(path9)) hit = rule.negate ? null : rule;
      return hit ? `ignored by ${IGNORE_FILE} (${hit.source})` : null;
    }
  };
}

// src/main/journal.ts
var crypto = __toESM(require("crypto"));
var fs7 = __toESM(require("fs"));
var path8 = __toESM(require("path"));
var DEFAULT_JOURNAL_LIMITS = Object.freeze({
  maxEntries: 1e3,
  maxAgeMs: 30 * 24 * 60 * 60 * 1e3,
  maxTotalBytes: 512 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  coalesceMs: 2 * 60 * 1e3
});
var ENTRY_ID = /^\d+-[a-f0-9]{16}$/;
function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function isInside(root, candidate) {
  const relative6 = path8.relative(root, candidate);
  return relative6 === "" || !relative6.startsWith(`..${path8.sep}`) && relative6 !== ".." && !path8.isAbsolute(relative6);
}
function validateLimits(limits) {
  for (const [name, value] of Object.entries(limits)) {
    const floor = name === "coalesceMs" ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < floor) {
      throw new Error(`${name} must be a ${floor === 0 ? "non-negative" : "positive"} integer.`);
    }
  }
}
var WriteJournal = class {
  constructor(userDataDirectory, options = {}) {
    this.userDataDirectory = userDataDirectory;
    this.limits = { ...DEFAULT_JOURNAL_LIMITS, ...options.limits };
    validateLimits(this.limits);
    this.writerLimits = { ...DEFAULT_JOURNAL_LIMITS, ...options.writerLimits };
    validateLimits(this.writerLimits);
    this.now = options.now ?? Date.now;
    this.reportError = options.reportError ?? ((message, error) => console.error(message, error));
  }
  userDataDirectory;
  limits;
  writerLimits;
  now;
  reportError;
  /**
   * `coalesce: false` records this pre-image even inside the coalescing
   * window: a change Neuron makes on its own (links rewritten after a rename)
   * has to be undoable by itself, not folded into the user's last edit.
   *
   * `required: true` (unattended writers, D42) reports `failed` instead of a
   * skip marker when the pre-image cannot be kept -- store unwritable, file
   * over the size cap or the whole budget -- so the caller can refuse to
   * overwrite; it is never coalesced away. Typing keeps D19.4: a failure never
   * blocks the write. `writer` (e.g. 'sync') tags the entry; tagged entries
   * have their own budget (`writerLimits`) and are pruned apart from the
   * user's own history, so a large pull never pushes that out.
   */
  capturePreImage(workspaceRoot, filePath, operation, options = {}) {
    const target = this.existingWorkspaceFile(workspaceRoot, filePath);
    if (target === "missing") return { status: "not-needed" };
    if (!target) return options.required ? { status: "failed", error: "Unsafe journal source." } : { status: "rejected" };
    if (!options.required && operation === "overwrite" && options.coalesce !== false && this.recentlyCaptured(target.workspaceRoot, target.relativePath, options.writer)) {
      return { status: "not-needed" };
    }
    try {
      const limits = options.writer ? this.writerLimits : this.limits;
      const fd = openSafeSync(target.safeRoot, target.fullPath);
      let bytes;
      let size;
      try {
        size = fs7.fstatSync(fd).size;
        if (size <= limits.maxFileBytes) {
          bytes = fs7.readFileSync(fd);
          size = bytes.length;
        }
      } finally {
        fs7.closeSync(fd);
      }
      if (options.required && (size > limits.maxFileBytes || size > limits.maxTotalBytes)) {
        throw new Error("Required pre-image exceeds the journal budget.");
      }
      const entry = {
        id: `${this.now()}-${crypto.randomBytes(8).toString("hex")}`,
        relativePath: target.relativePath,
        operation,
        createdAt: this.now(),
        originalBytes: size,
        state: size > limits.maxFileBytes ? "skipped" : "captured",
        ...options.writer ? { writer: options.writer } : {}
      };
      const store = this.storeDirectory(target.workspaceRoot);
      fs7.mkdirSync(this.userDataDirectory, { recursive: true });
      mkdirSafeSync(this.userDataDirectory, store);
      if (entry.state === "skipped") {
        entry.skipReason = "file-too-large";
      } else {
        entry.sha256 = sha256(bytes);
        const bin = openSafeSync(this.userDataDirectory, path8.join(store, `${entry.id}.bin`), "create");
        try {
          fs7.writeFileSync(bin, bytes);
          fs7.fsyncSync(bin);
        } finally {
          fs7.closeSync(bin);
        }
      }
      try {
        this.writeEntry(store, entry);
      } catch (error) {
        if (entry.state === "captured") {
          try {
            unlinkSafeSync(this.userDataDirectory, path8.join(store, `${entry.id}.bin`));
          } catch {
          }
        }
        throw error;
      }
      this.pruneStore(store);
      if (options.required && !fs7.existsSync(path8.join(store, `${entry.id}.json`))) throw new Error("Required pre-image was not retained.");
      return { status: entry.state, entry };
    } catch (error) {
      const message = `Failed to journal ${operation} pre-image for ${target.relativePath}.`;
      try {
        this.reportError(message, error);
      } catch {
      }
      return { status: "failed", error: message };
    }
  }
  list(workspaceRoot) {
    const root = this.workspaceRoot(workspaceRoot);
    if (!root) return [];
    const store = this.storeDirectory(root);
    if (!fs7.existsSync(store)) return [];
    return this.readEntries(store).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }
  restore(workspaceRoot, entryId) {
    if (!ENTRY_ID.test(entryId)) return { success: false, error: "Invalid journal entry." };
    const root = this.workspaceRoot(workspaceRoot);
    if (!root) return { success: false, error: "Invalid workspace root." };
    try {
      const store = this.storeDirectory(root);
      const entry = this.readEntry(path8.join(store, `${entryId}.json`));
      if (!entry || entry.id !== entryId) return { success: false, error: "Journal entry not found." };
      if (entry.state === "skipped") return { success: false, error: "The pre-image was skipped because the file exceeded the size limit." };
      if (!entry.sha256) return { success: false, error: "Journal entry is incomplete." };
      const destination = this.restoreDestination(root, entry.relativePath);
      if (!destination) return { success: false, error: "Journal entry points outside the workspace." };
      const bytes = readSafeSync(this.userDataDirectory, path8.join(store, `${entry.id}.bin`));
      if (bytes.length !== entry.originalBytes || sha256(bytes) !== entry.sha256) {
        return { success: false, error: "Journal pre-image failed its integrity check." };
      }
      writeSafeAtomicSync(root, destination, bytes);
      return { success: true, path: destination, bytes: bytes.length };
    } catch (error) {
      const message = "Failed to restore journal entry.";
      try {
        this.reportError(message, error);
      } catch {
      }
      return { success: false, error: message };
    }
  }
  /** True when an overwrite pre-image for this file is younger than coalesceMs. */
  recentlyCaptured(workspaceRoot, relativePath, writer) {
    try {
      const store = this.storeDirectory(workspaceRoot);
      if (!fs7.existsSync(store)) return false;
      const cutoff = this.now() - (writer ? this.writerLimits : this.limits).coalesceMs;
      return this.readEntries(store).some(
        (entry) => entry.relativePath === relativePath && entry.writer === writer && entry.createdAt >= cutoff
      );
    } catch {
      return false;
    }
  }
  workspaceRoot(workspaceRoot) {
    try {
      const root = fs7.realpathSync.native(path8.resolve(workspaceRoot));
      return fs7.statSync(root).isDirectory() ? root : null;
    } catch {
      return null;
    }
  }
  /**
   * `workspaceRoot` is the real root (it keys the store); `safeRoot` is the
   * root as the caller gave it, which `fullPath` is lexically under, for the
   * handle-based read.
   */
  existingWorkspaceFile(workspaceRoot, filePath) {
    const root = this.workspaceRoot(workspaceRoot);
    if (!root) return null;
    const lexicalRoot = path8.resolve(workspaceRoot);
    const lexicalTarget = path8.resolve(filePath);
    if (!isInside(lexicalRoot, lexicalTarget) || lexicalTarget === lexicalRoot) return null;
    try {
      checkSafePath(lexicalRoot, lexicalTarget, true);
      if (!fs7.existsSync(lexicalTarget)) return "missing";
      const lstat = fs7.lstatSync(lexicalTarget);
      if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
      const fullPath = fs7.realpathSync.native(lexicalTarget);
      if (!isInside(root, fullPath) || fullPath === root) return null;
      return {
        workspaceRoot: root,
        safeRoot: lexicalRoot,
        fullPath: lexicalTarget,
        relativePath: path8.relative(root, fullPath).split(path8.sep).join("/")
      };
    } catch {
      return null;
    }
  }
  restoreDestination(workspaceRoot, relativePath) {
    if (!relativePath || relativePath.includes("\0") || path8.isAbsolute(relativePath)) return null;
    const destination = path8.resolve(workspaceRoot, relativePath.split("/").join(path8.sep));
    if (!isInside(workspaceRoot, destination) || destination === workspaceRoot) return null;
    let existing = destination;
    while (!fs7.existsSync(existing)) {
      const parent = path8.dirname(existing);
      if (parent === existing) return null;
      existing = parent;
    }
    try {
      if (!isInside(workspaceRoot, fs7.realpathSync.native(existing))) return null;
      if (fs7.existsSync(destination) && fs7.lstatSync(destination).isSymbolicLink()) return null;
      return destination;
    } catch {
      return null;
    }
  }
  storeDirectory(workspaceRoot) {
    return path8.join(path8.resolve(this.userDataDirectory), "journal", sha256(workspaceRoot));
  }
  writeEntry(store, entry) {
    const destination = path8.join(store, `${entry.id}.json`);
    writeSafeAtomicSync(this.userDataDirectory, destination, JSON.stringify(entry));
  }
  readEntry(file) {
    try {
      const value = JSON.parse(fs7.readFileSync(file, "utf-8"));
      if (!value || typeof value.id !== "string" || !ENTRY_ID.test(value.id) || typeof value.relativePath !== "string" || value.operation !== "overwrite" && value.operation !== "delete" || typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt) || typeof value.originalBytes !== "number" || !Number.isSafeInteger(value.originalBytes) || value.originalBytes < 0 || value.state !== "captured" && value.state !== "skipped" || value.writer !== void 0 && (typeof value.writer !== "string" || !value.writer)) return null;
      return value;
    } catch {
      return null;
    }
  }
  readEntries(store) {
    return fs7.readdirSync(store).filter((name) => ENTRY_ID.test(name.slice(0, -5)) && name.endsWith(".json")).map((name) => this.readEntry(path8.join(store, name))).filter((entry) => entry !== null);
  }
  pruneStore(store) {
    const all = this.readEntries(store);
    for (const unattended of [false, true]) {
      this.pruneEntries(store, all.filter((entry) => Boolean(entry.writer) === unattended), unattended ? this.writerLimits : this.limits);
    }
  }
  pruneEntries(store, entries, limits) {
    entries.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const cutoff = this.now() - limits.maxAgeMs;
    for (const entry of entries.filter((item) => item.createdAt < cutoff)) this.removeEntry(store, entry);
    entries = entries.filter((item) => item.createdAt >= cutoff);
    while (entries.length > limits.maxEntries) this.removeEntry(store, entries.shift());
    let totalBytes = entries.reduce((sum, entry) => sum + (entry.state === "captured" ? entry.originalBytes : 0), 0);
    while (totalBytes > limits.maxTotalBytes && entries.length > 1) {
      const oldest = entries.shift();
      this.removeEntry(store, oldest);
      if (oldest.state === "captured") totalBytes -= oldest.originalBytes;
    }
  }
  /**
   * For sync (D42); nothing calls it yet but tests. A write nobody watches:
   * the pre-image capture is required, and the write is atomic with no
   * in-place fallback. If the capture fails (store unwritable, file over the
   * size cap or the writer budget), the file is NOT overwritten: the incoming
   * version goes beside it as `<name> (conflict <device> <date>).<ext>`, and
   * the result says so. Sync must call this inside the per-file save queue.
   */
  async writeUnattended(workspaceRoot, file, data, device, writer = "sync") {
    checkSafePath(workspaceRoot, file, true);
    const captured = this.capturePreImage(workspaceRoot, file, "overwrite", { required: true, coalesce: false, writer });
    const conflict = captured.status !== "captured" && captured.status !== "not-needed";
    let destination = file;
    let reserved = false;
    if (conflict) {
      const ext = path8.extname(file);
      const name = path8.basename(file, ext);
      const label = device.replace(/[^a-zA-Z0-9_-]/g, "_") || "device";
      const date = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
      const base = path8.join(path8.dirname(file), `${name} (conflict ${label} ${date})`);
      const published = this.publishNew(workspaceRoot, base, ext, data);
      if (published) return { path: published, conflict };
      destination = `${base}${ext}`;
      for (let n = 1; ; n++) {
        try {
          fs7.closeSync(openSafeSync(workspaceRoot, destination, "create"));
          reserved = true;
          break;
        } catch (error) {
          if (error.code !== "EEXIST" || n > 1e3) throw error;
          destination = `${base} (${n})${ext}`;
        }
      }
    }
    try {
      await writeAtomically(destination, data, `${destination}.${crypto.randomBytes(8).toString("hex")}.tmp`, { root: workspaceRoot, noInPlaceFallback: true });
    } catch (error) {
      if (reserved) try {
        unlinkSafeSync(workspaceRoot, destination);
      } catch {
      }
      throw error;
    }
    return { path: destination, conflict };
  }
  /**
   * Write `data` under the first free `<base>[ (n)]<ext>` without ever replacing
   * a file: a complete, fsynced temp file is hard-linked into place, so a crash
   * leaves at most a `.tmp` (skipped by the walk and by sync), never an empty or
   * partial copy. Null when the drive has no hard links.
   */
  publishNew(workspaceRoot, base, ext, data) {
    const temp = `${base}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    const fd = openSafeSync(workspaceRoot, temp, "create");
    try {
      fs7.writeFileSync(fd, data);
      fs7.fsyncSync(fd);
    } finally {
      fs7.closeSync(fd);
    }
    try {
      for (let n = 0; n <= 1e3; n++) {
        const destination = n === 0 ? `${base}${ext}` : `${base} (${n})${ext}`;
        checkSafePath(workspaceRoot, destination, true);
        try {
          fs7.linkSync(temp, destination);
        } catch (error) {
          const code = error.code;
          if (code === "EEXIST") continue;
          if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") return null;
          throw error;
        }
        if (process.platform !== "win32") {
          const dir = fs7.openSync(path8.dirname(destination), "r");
          try {
            fs7.fsyncSync(dir);
          } finally {
            fs7.closeSync(dir);
          }
        }
        return destination;
      }
      throw Object.assign(new Error("No free conflict-copy name"), { code: "EEXIST" });
    } finally {
      try {
        fs7.unlinkSync(temp);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  /**
   * For sync (D42); nothing calls it yet but tests. A delete nobody watches:
   * the pre-image is captured (required), then the file goes to the OS trash
   * through `trash` (Electron's shell.trashItem, injected). No trash, a failed
   * capture or a failed trash all refuse: the file is never unlinked instead.
   */
  async deleteUnattended(workspaceRoot, file, trash, writer = "sync") {
    if (!trash) return { success: false, error: "OS trash is unavailable." };
    const captured = this.capturePreImage(workspaceRoot, file, "delete", { required: true, coalesce: false, writer });
    if (captured.status !== "captured") return { success: false, error: "Required delete pre-image was not captured." };
    try {
      await trashSafe(workspaceRoot, file, trash);
      return { success: true };
    } catch {
      return { success: false, error: "Could not move file to OS trash." };
    }
  }
  removeEntry(store, entry) {
    fs7.unlinkSync(path8.join(store, `${entry.id}.json`));
    if (entry.state === "captured") {
      try {
        fs7.unlinkSync(path8.join(store, `${entry.id}.bin`));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
};
var activeJournal = null;
function configureWriteJournal(userDataDirectory, options = {}) {
  activeJournal = new WriteJournal(userDataDirectory, options);
  return activeJournal;
}
function capturePreImage(workspaceRoot, filePath, operation, options = {}) {
  if (!activeJournal) {
    const error = "Write journal is not configured.";
    console.error(error);
    return { status: "failed", error };
  }
  return activeJournal.capturePreImage(workspaceRoot, filePath, operation, options);
}
function listJournalEntries(workspaceRoot) {
  return activeJournal?.list(workspaceRoot) ?? [];
}
function restoreJournalEntry(workspaceRoot, entryId) {
  return activeJournal?.restore(workspaceRoot, entryId) ?? { success: false, error: "Write journal is not configured." };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_JOURNAL_LIMITS,
  IGNORE_FILE,
  RENAME_ATTEMPTS,
  RENAME_RETRY_CODES,
  SAVE_CONFLICT,
  SCHEDULE,
  SyncHost,
  WriteJournal,
  capturePreImage,
  configureWriteJournal,
  createSaveQueue,
  createWorkspaceIO,
  isOutsideChange,
  listJournalEntries,
  parseIgnore,
  restoreJournalEntry,
  saveConflict,
  saveKey,
  textHash,
  writeAtomically
});

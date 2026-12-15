// Shared setup for tools/unit/sync-crypto.test.mjs and tools/unit/sync-chunker.test.mjs:
// bundle src/main/sync with esbuild into a temp CommonJS file under tools/,
// load it, and wait for libsodium. CommonJS on purpose: libsodium's Emscripten
// glue uses require() and __dirname, which an ESM bundle does not have.
import { build } from 'esbuild';
import { readFileSync, writeFileSync, rmSync, mkdirSync, realpathSync, promises } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import assert from 'node:assert/strict';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const fixturesDir = join(root, 'tools', 'unit', 'fixtures', 'sync-v1');

export function trackChildProcesses() {
  const children = new Map();
  return {
    add(child) {
      // Close follows exit and release of IPC and stdio handles.
      const closed = new Promise((resolve) => child.once('close', resolve));
      children.set(child, closed);
      void closed.then(() => children.delete(child));
    },
    async close() {
      const closing = [...children];
      for (const [child] of closing) if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.all(closing.map(([, closed]) => closed));
    },
  };
}

export async function removeSyncScratch(scratch, prefix) {
  const resolved = realpathSync(scratch);
  assert.equal(dirname(resolved), realpathSync(join(root, 'tools')));
  assert.ok(basename(resolved).startsWith(prefix), resolved);
  await promises.rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}

/**
 * `--store=s3|graph|dropbox|drive`: that store's fake server (serving a directory), or
 * the folder store. `--store=server` has no fake: the caller starts real Neuron Servers.
 */
export async function storeUnderTest() {
  const fakes = { s3: 'fake-s3.mjs#startFakeS3', graph: 'fake-graph.mjs#startFakeGraph', dropbox: 'fake-dropbox.mjs#startFakeDropbox', drive: 'fake-drive.mjs#startFakeGoogleDrive' };
  const STORE = process.argv.find((a) => a.startsWith('--store='))?.slice('--store='.length) ?? 'folder';
  // `peer`: the engine syncs against a local replica folder (P4a); peers are tested in sync-peer.
  if (STORE === 'folder' || STORE === 'server' || STORE === 'peer') return { STORE, fake: null };
  if (!Object.hasOwn(fakes, STORE)) throw new Error(`Unknown --store=${STORE}`);
  const [file, start] = fakes[STORE].split('#');
  return { STORE, fake: await (await import(`./helpers/${file}`))[start]() };
}

/** `extra`: more modules to re-export, as paths relative to src/main/sync (for example 'oauth-callback'). */
export async function loadSync(tag, extra = []) {
  const { outputFiles } = await build({
    stdin: {
      contents: ['sodium', 'codec', 'keys', 'format', 'chunker', 'types', 'folder-store', 'state-store', 'planner', 'remote', 'engine', 'pairing', 'sync-network', 's3-store', 'rest-stores', 'drive-store', 'oauth', 'neuron-server-store', ...extra].map((m) => `export * from './src/main/sync/${m}';`).join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const tmp = join(root, 'tools', `.${tag}.tmp.cjs`);
  writeFileSync(tmp, outputFiles[0].text);
  let sync;
  try {
    sync = createRequire(import.meta.url)(tmp);
  } finally {
    rmSync(tmp, { force: true });
  }
  await sync.initSodium();
  return sync;
}

export function makeHelpers(sync) {
  const s = sync.sodium();
  const enc = new TextEncoder();
  const hex = (b) => sync.toHex(b);
  const unhex = (h) => Uint8Array.from(Buffer.from(h, 'hex'));

  /** Deterministic bytes for a label: XChaCha20 keystream under BLAKE2b-256(label). */
  const labelBytes = (label, n, counter = 0) => {
    const nonce = new Uint8Array(24);
    new DataView(nonce.buffer).setUint32(0, counter, true);
    return s.crypto_stream_xchacha20_xor(new Uint8Array(n), nonce, s.crypto_generichash(32, enc.encode(label), null));
  };

  /** A seam Rng that yields a fresh deterministic block per call. */
  const seqRng = (label) => {
    let counter = 0;
    return (n) => labelBytes(label, n, counter++);
  };

  /** mulberry32: small seeded PRNG for fuzz and test inputs. */
  const prng = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0);
    };
  };

  /**
   * Make libsodium's own randomness (secretstream headers, sealed-box
   * ephemeral keys) deterministic for the duration of fn. Test-only: it patches
   * the loaded module object, never production code.
   */
  const withDeterministicSodium = (seed, fn) => {
    const module = s.libsodium;
    assert.equal(typeof module?.getRandomValue, 'function', 'libsodium RNG hook not found: vectors cannot be reproduced');
    const original = module.getRandomValue;
    const next = prng(seed);
    module.getRandomValue = () => next();
    try {
      return fn();
    } finally {
      module.getRandomValue = original;
    }
  };

  /** Run fn with call counters on the named sodium functions. */
  const spy = (names, fn) => {
    const calls = Object.fromEntries(names.map((n) => [n, 0]));
    const originals = Object.fromEntries(names.map((n) => [n, s[n]]));
    for (const n of names) s[n] = (...args) => { calls[n]++; return originals[n](...args); };
    try {
      fn();
    } finally {
      for (const n of names) s[n] = originals[n];
    }
    return calls;
  };

  /** Assert fn throws SyncFormatError with a code in `codes`; nothing returned. */
  const rejects = (fn, codes, what) => {
    const allowed = Array.isArray(codes) ? codes : [codes];
    let result;
    try {
      result = fn();
    } catch (error) {
      assert.ok(error instanceof sync.SyncFormatError, `${what}: threw ${error?.name}: ${error?.message}`);
      assert.ok(allowed.includes(error.code), `${what}: code ${error.code} (${error.message}), expected ${allowed.join('|')}`);
      return error;
    }
    assert.fail(`${what}: accepted (returned ${typeof result})`);
  };

  /** Known-answer fixtures: compare, or write once with --write-vectors (never overwrites). */
  const checkVectors = (name, actual) => {
    const file = join(fixturesDir, name);
    const json = `${JSON.stringify(actual, null, 2)}\n`;
    let text;
    try {
      text = readFileSync(file, 'utf-8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      assert.ok(process.argv.includes('--write-vectors'), `${file} is missing (run with --write-vectors to create it once)`);
      mkdirSync(fixturesDir, { recursive: true });
      writeFileSync(file, json, { flag: 'wx' }); // exclusive create: never overwrites
      console.log(`  wrote ${file}`);
      return JSON.parse(json);
    }
    const frozen = JSON.parse(text);
    assert.deepEqual(actual, frozen, `${name}: output drifted from the frozen vectors`);
    return frozen;
  };

  return { s, enc, hex, unhex, labelBytes, seqRng, prng, withDeterministicSodium, spy, rejects, checkVectors };
}

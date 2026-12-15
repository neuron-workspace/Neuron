import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadSync } from './sync-test-helpers.mjs';

const { StateStore } = await loadSync('sync-state-store');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'neuron-state-')));
const file = path.join(root, 'state.json');
const schema = z.object({ version: z.number() });
const store = new StateStore(root);
const rename = fs.promises.rename;
try {
  await store.write({ version: 0 }, schema);
  let holds = 2, attempts = 0;
  fs.promises.rename = async (from, to) => {
    if (to === file) {
      attempts++;
      if (holds-- > 0) {
        assert.deepEqual(await store.read(schema), { version: 0 }, 'an open reader still sees the complete previous state');
        throw Object.assign(new Error('file is temporarily held'), { code: 'EPERM' });
      }
    }
    return rename(from, to);
  };
  await Promise.all([store.write({ version: 1 }, schema), new StateStore(root).write({ version: 2 }, schema)]);
  assert.equal(attempts, 4);
  assert.deepEqual(await store.read(schema), { version: 2 });
  fs.promises.rename = async (from, to) => {
    if (to === file) throw Object.assign(new Error('file remains held'), { code: 'EPERM' });
    return rename(from, to);
  };
  await assert.rejects(() => store.write({ version: 3 }, schema), /remains held/);
  assert.deepEqual(await store.read(schema), { version: 2 }, 'a permanent lock preserves the last state');
  assert.deepEqual(fs.readdirSync(root), ['state.json'], 'the staged write is removed');
  console.log('sync-state-store: transient holds retry in order; permanent holds preserve state');
} finally {
  fs.promises.rename = rename;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

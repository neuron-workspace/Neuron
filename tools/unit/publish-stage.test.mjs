import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish-stage.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { stageNotes } = createRequire(import.meta.url)('../.publish-test.cjs');
fs.rmSync(moduleFile);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-publish-test-'));
const root = path.join(base, 'workspace'); fs.mkdirSync(root);
const put = (name, value) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
let preview;
try {
  put('public.md', '---\npublish: true\n---\n<script>alert(1)</script> [[private|private note]]');
  put('private.md', '---\npublish: true\nprivate: true\n---\nsecret');
  put('unmarked.md', 'not marked');
  put('.neuron/hidden.md', '---\npublish: true\n---\nhidden');
  preview = stageNotes(root, base);
  assert.deepEqual(preview.files.map((f) => f.path), ['public.html']);
  assert.deepEqual(preview.strippedLinks, ['public.md: private|private note']);
  const bytes = fs.readFileSync(path.join(preview.directory, 'public.html'));
  assert.equal(preview.files[0].size, bytes.length);
  assert.equal(preview.files[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.match(bytes.toString(), /&lt;script&gt;/);
  assert.doesNotMatch(bytes.toString(), /<script>/);
  assert.throws(() => stageNotes(root, root), /outside/);
  fs.rmSync(preview.directory, { recursive: true });
  put('secret.md', '---\npublish: true\n---\napi_key = "abcdefghijk"');
  preview = stageNotes(root, base);
  assert.match(preview.errors.join('\n'), /credential assignment/);
  console.log('publish staging tests passed');
} finally { fs.rmSync(base, { recursive: true, force: true }); }


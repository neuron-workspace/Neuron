import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { test } from 'node:test';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish-stage.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { stageNotes, scanSecretLabels } = createRequire(import.meta.url)('../.publish-test.cjs');
fs.rmSync(moduleFile);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-publish-test-'));
const root = path.join(base, 'workspace'); fs.mkdirSync(root);
const put = (name, value) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
let preview;
try {
  put('public.md', '---\npublish: true\n---\n# Heading\n\n<script>alert(1)</script>\n\n[[private|private note]] [published](other.md) [unsafe](javascript:alert(1))');
  put('other.md', '---\npublish: true\n---\nOther');
  put('private.md', '---\npublish: true\nprivate: true\n---\nsecret');
  put('unmarked.md', 'not marked');
  put('.neuron/hidden.md', '---\npublish: true\n---\nhidden');
  for (const name of ['.env.production', 'id_rsa', 'certificate.pem', 'folder/run.exe', 'journal/entry.md', 'sync-state/state.md']) put(name, 'private');
  preview = stageNotes(root, base, { noindex: true });
  assert.deepEqual(preview.files.map((f) => f.path), ['_headers', 'other.html', 'public.html', 'vercel.json']);
  for (const name of ['.neuron', '.env.production', 'id_rsa', 'certificate.pem', 'folder/run.exe', 'journal', 'sync-state', 'private.md']) assert.ok(preview.blocked.includes(name), name);
  assert.deepEqual(preview.strippedLinks, ['public.md: 2 links']);
  const bytes = fs.readFileSync(path.join(preview.directory, 'public.html'));
  const publicFile = preview.files.find(f => f.path === 'public.html');
  assert.equal(publicFile.size, bytes.length);
  assert.equal(publicFile.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.match(bytes.toString(), /<h1>Heading<\/h1>/);
  assert.match(bytes.toString(), /href="other.html"/);
  assert.doesNotMatch(bytes.toString(), /href="javascript:/);
  assert.match(fs.readFileSync(path.join(preview.directory, '_headers'), 'utf8'), /X-Robots-Tag: noindex/);
  assert.match(fs.readFileSync(path.join(preview.directory, 'vercel.json'), 'utf8'), /Content-Security-Policy/);
  assert.match(bytes.toString(), /&lt;script&gt;/);
  assert.doesNotMatch(bytes.toString(), /<script[\t\n\f\r />]/i);
  assert.throws(() => stageNotes(root, root), /outside/);
  fs.rmSync(preview.directory, { recursive: true });
  put('secret.md', '---\npublish: true\n---\napi_key = "abcdefghijk"');
  preview = stageNotes(root, base);
  assert.match(preview.errors.join('\n'), /credential assignment/);
  for (const [sample, label] of [
    ['-----BEGIN RSA PRIVATE KEY-----', 'private key'],
    ['AKIA1234567890ABCDEF', 'AWS access key'], // nosemgrep: detected-aws-access-key-id-value -- fake key the secret scanner must catch
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'GitHub token'],
    ['glpat-abcdefghijklmnopqrstuv', 'GitLab token'],
    ['xoxb-123456789012-abcdefghijk', 'Slack token'],
    ['AIza' + 'a'.repeat(35), 'Google API key'],
    ['sk_live_' + 'a'.repeat(24), 'Stripe key'],
  ]) assert.ok(scanSecretLabels(sample).includes(label));
  console.log('publish staging tests passed');
} finally { fs.rmSync(base, { recursive: true, force: true }); }

for (const budget of ['input', 'output']) {
  test(`staging enforces the aggregate ${budget} budget and removes its output`, t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-budget-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const workspace = path.join(temp, 'workspace');
    fs.mkdirSync(workspace);
    const content = budget === 'input' ? 'a'.repeat(800) : '<script>' + '&'.repeat(800) + '</script>';
    for (let index = 0; index < 2; index++) {
      fs.writeFileSync(path.join(workspace, `${index}.md`), `---\npublish: true\n---\n${content}`);
    }
    const limits = { input: budget === 'input' ? 1200 : 10000, output: budget === 'output' ? 5500 : 10000 };
    assert.throws(() => stageNotes(workspace, temp, { limits }), new RegExp(`publish.*${budget}.*limit`, 'i'));
    assert.deepEqual(fs.readdirSync(temp), ['workspace']);
  });
}

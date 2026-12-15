// "Publish…" marks notes with publish: true through the properties serializer; the build must then pick them up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ stdin: { contents: `
  export { markForPublish, notesToMark, isPublishable } from './src/renderer/features/publish/mark';
  export { notePathsOf } from './src/main/ipc/publish/selection';
  export { stageNotes } from './src/main/ipc/publish-stage';
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const moduleFile = path.join('tools', '.publish-mark-test.cjs');
fs.writeFileSync(moduleFile, outputFiles[0].text);
const { markForPublish, notesToMark, isPublishable, notePathsOf, stageNotes } = createRequire(import.meta.url)('../.publish-mark-test.cjs');
fs.rmSync(moduleFile);

// Marking keeps other keys, comments, the body, CRLF and a BOM.
const plain = markForPublish('# Title\n\nBody');
assert.equal(plain.kind, 'changed');
assert.match(plain.text, /^---\npublish: true\n---\n# Title\n\nBody$/);
const kept = markForPublish('---\ntitle: Hello # greeting\ntags: [a, b]\n---\nBody\n');
assert.equal(kept.kind, 'changed');
assert.match(kept.text, /title: Hello # greeting/);
assert.match(kept.text, /publish: true/);
assert.ok(kept.text.endsWith('---\nBody\n'));
const crlf = markForPublish('\uFEFF---\r\ntitle: x\r\n---\r\nBody');
assert.ok(crlf.text.startsWith('\uFEFF---\r\n') && crlf.text.includes('publish: true\r\n') && crlf.text.endsWith('---\r\nBody'));
const unpublished = markForPublish('---\npublish: false\n---\nBody');
assert.match(unpublished.text, /publish: true/);
assert.doesNotMatch(unpublished.text, /publish: false/);
const scalar = markForPublish('---\ntags: single # keep the original YAML\n---\nBody');
assert.match(scalar.text, /tags: single # keep the original YAML/);
// Nothing is written when it would lose data or cannot help.
assert.deepEqual(markForPublish('---\npublish: true\n---\nBody'), { kind: 'already' });
assert.deepEqual(markForPublish('---\nprivate: true\n---\nBody'), { kind: 'private' });
assert.deepEqual(markForPublish('---\ntitle: [unclosed\n---\nBody'), { kind: 'invalid' });
assert.deepEqual(markForPublish('Error: This file is too large to open in Neuron (over 25 MB).'), { kind: 'unreadable' });

// Folders expand to the notes in them; .mdx, other files and dot folders are left out.
const notes = ['a.md', 'docs/b.md', 'docs/deep/c.MD', 'docs/d.mdx', 'docs/e.csv', 'docs/.hidden/f.md', 'docsextra/g.md'];
assert.deepEqual(notesToMark('docs', true, notes), ['docs/b.md', 'docs/deep/c.MD']);
assert.deepEqual(notesToMark('', true, notes), ['a.md', 'docs/b.md', 'docs/deep/c.MD', 'docsextra/g.md']);
assert.deepEqual(notesToMark('docs/d.mdx', false, notes), []);
assert.equal(isPublishable('x.md'), true);

// What main accepts as a selection from a workspace window.
assert.deepEqual(notePathsOf(['a.md', 'docs/b.md', 'a.md']), ['a.md', 'docs/b.md']);
for (const bad of [[], 'a.md', [42], ['../a.md'], ['/abs.md'], ['C:/x.md'], ['a\\b.md'], ['docs//b.md'], ['a.txt'], ['./a.md'], ['a\n.md'], [`${'x'.repeat(1030)}.md`], Array(10001).fill('a.md')]) {
  assert.equal(notePathsOf(bad), null, JSON.stringify(bad).slice(0, 40));
}

// A note marked this way is what the build publishes.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-mark-'));
const root = path.join(base, 'workspace'); fs.mkdirSync(root);
try {
  fs.writeFileSync(path.join(root, 'note.md'), kept.text);
  fs.writeFileSync(path.join(root, 'crlf.md'), crlf.text);
  fs.writeFileSync(path.join(root, 'plain.md'), plain.text);
  const preview = stageNotes(root, base);
  assert.deepEqual(preview.files.map(f => f.path), ['_headers', 'crlf.html', 'note.html', 'plain.html', 'vercel.json']);
  assert.deepEqual(preview.errors, []);
  fs.rmSync(preview.directory, { recursive: true, force: true });
} finally { fs.rmSync(base, { recursive: true, force: true }); }
console.log('publish-mark: marking, folder expansion, selection validation and build pickup passed');

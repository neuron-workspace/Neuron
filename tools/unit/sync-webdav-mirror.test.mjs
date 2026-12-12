import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadSync } from './sync-test-helpers.mjs';
import { startFakeWebDav } from './helpers/fake-webdav.mjs';

// Exercises src/main/sync/webdav-mirror.ts against the fake server.
const { WebDavClient, mirrorWebDav } = await loadSync('webdav-mirror', ['webdav-client', 'webdav-mirror']);
const fake = await startFakeWebDav();
const client = new WebDavClient(fake.url, 'user', 'password');
const digest = b => createHash('sha256').update(b).digest('hex');
function workspace(initial = {}) {
  const files = new Map(Object.entries(initial).map(([p, v]) => [p, Buffer.from(v)]));
  return {
    files,
    async list() { return [...files].map(([path, b]) => ({ path, size: b.length, mtimeMs: 0 })); },
    async read(p) { return files.get(p) ?? null; },
    async compareAndWrite(p, expected, bytes) {
      const current = files.get(p);
      if ((current ? digest(current) : null) !== expected) return false;
      files.set(p, Buffer.from(bytes)); return true;
    },
  };
}
try {
  await client.put('Note.md', Buffer.from('server spelling'), { ifNoneMatch: '*' });
  const alias = workspace({ 'note.md': 'local edit', 'unrelated.md': 'untouched' });
  await assert.rejects(mirrorWebDav(client, alias, {}, 'Alice'), /Note\.md, note\.md/);
  assert.equal(await client.get('note.md', 100), null);
  assert.equal(await client.get('unrelated.md', 100), null);
  await client.delete('Note.md');
  await client.put('caf\u00e9.md', Buffer.from('server spelling'), { ifNoneMatch: '*' });
  await assert.rejects(mirrorWebDav(client, workspace({ 'cafe\u0301.md': 'local edit' }), {}, 'Alice'), /Unicode spelling/);
  await client.delete('caf\u00e9.md');
  const a = workspace({ 'dir/note.md': 'initial', '.neuron/secret': 'secret', 'scratch.tmp': 'temp' });
  let sa = await mirrorWebDav(client, a, {}, 'Alice');
  assert.equal((await client.get('dir/note.md', 100)).bytes.toString(), 'initial');
  assert.equal(await client.get('.neuron/secret', 100), null);
  assert.equal(await client.get('scratch.tmp', 100), null);
  const b = workspace(); let sb = await mirrorWebDav(client, b, {}, 'Bob');
  assert.equal(b.files.get('dir/note.md').toString(), 'initial');
  a.files.set('dir/note.md', Buffer.from('Alice edit'));
  sa = await mirrorWebDav(client, a, sa, 'Alice');
  sb = await mirrorWebDav(client, b, sb, 'Bob');
  assert.equal(b.files.get('dir/note.md').toString(), 'Alice edit');
  a.files.set('dir/note.md', Buffer.from('Alice again'));
  b.files.set('dir/note.md', Buffer.from('Bob edit'));
  [sa, sb] = await Promise.all([mirrorWebDav(client, a, sa, 'Alice'), mirrorWebDav(client, b, sb, 'Bob')]);
  // A failed conditional write is retried on the next pass and produces a copy.
  sa = await mirrorWebDav(client, a, sa, 'Alice');
  sb = await mirrorWebDav(client, b, sb, 'Bob');
  const entries = await client.propfind('dir');
  const contents = await Promise.all(entries.filter(e => !e.collection).map(async e => (await client.get(e.path, 100)).bytes.toString()));
  assert.ok(contents.includes('Alice again'));
  assert.ok(contents.includes('Bob edit'));
  assert.ok(entries.some(e => /\(conflict, (Alice|Bob), [a-f0-9]{16}\)\.md$/.test(e.path)));
  const c = workspace(); let sc = await mirrorWebDav(client, c, {}, 'Carol');
  const original = c.compareAndWrite;
  let raced = false;
  c.compareAndWrite = async (p, expected, bytes) => {
    if (p === 'dir/note.md' && !raced) { raced = true; c.files.set(p, Buffer.from('outside edit')); }
    return original(p, expected, bytes);
  };
  const latest = await client.get('dir/note.md', 100);
  await client.put('dir/note.md', Buffer.from('remote edit'), { ifMatch: latest.etag });
  sc = await mirrorWebDav(client, c, sc, 'Carol');
  assert.equal(c.files.get('dir/note.md').toString(), 'outside edit');
  sc = await mirrorWebDav(client, c, sc, 'Carol');
  assert.ok([...c.files].some(([p, bytes]) => p.includes('(conflict, Carol,') && bytes.toString() === 'outside edit'));
  console.log('WebDAV mirror tests passed');
} finally { await fake.close(); }

import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { loadSync } from './sync-test-helpers.mjs';
import { startFakeWebDav } from './helpers/fake-webdav.mjs';

// Exercises src/main/sync/webdav-client.ts directly through the test bundle.
const { WebDavClient, parseMultistatus } = await loadSync('sync-webdav', ['webdav-client']);
const fake = await startFakeWebDav();
try {
  const client = new WebDavClient(fake.url, 'user', 'password');
  const data = Buffer.from('hello');
  await client.mkcol('folder');
  assert.equal(await client.put('folder/a & b.md', data, { ifNoneMatch: '*' }), true);
  assert.equal(await client.put('folder/a & b.md', Buffer.from('bad'), { ifNoneMatch: '*' }), false);
  const file = await client.get('folder/a & b.md', 5);
  assert.equal(file.bytes.toString(), 'hello');
  assert.equal(await client.put('folder/a & b.md', data, { ifMatch: '"stale"' }), false);
  assert.equal(await client.put('folder/a & b.md', Buffer.from('new'), { ifMatch: file.etag }), true);
  await assert.rejects(client.get('folder/a & b.md', 2), e => e.code === 'size');
  assert.equal(await client.putViaMove('folder/a & b.md', data), false);
  assert.equal(await client.putViaMove('folder/new.md', data), true);
  const entries = await client.propfind('folder');
  assert.deepEqual(entries.map(e => e.path), ['folder', 'folder/a & b.md', 'folder/new.md']);
  assert.equal(entries[0].collection, true);
  assert.ok(fake.requests.some(r => r.method === 'PROPFIND' && r.headers.depth === '1'));
  assert.ok(fake.requests.some(r => r.method === 'MOVE' && r.headers.overwrite === 'F'));
  await client.delete('folder/new.md'); assert.equal(await client.get('folder/new.md', 10), null);
  await assert.rejects(client.get('../outside', 10), /path/);
  await assert.rejects(client.put('folder/a & b.md', data, { ifMatch: '*' }), /strong/);
  await assert.rejects(client.putViaMove('../outside', data), /path/);
  fake.ignoreIfNoneMatch = true;
  assert.equal(await client.put('folder/a & b.md', data, { ifNoneMatch: '*' }), true);
  assert.equal(await client.putViaMove('folder/a & b.md', Buffer.from('bad')), false);
  fake.foreignHref = true; await assert.rejects(client.propfind('folder'), /Invalid/); fake.foreignHref = false;
  for (const xml of ['<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><x/>', '<d:multistatus xmlns:d="DAV:"><d:response><d:href>&evil;</d:href></d:response></d:multistatus>', '<d:multistatus xmlns:d="DAV:">' + '<a>'.repeat(33) + '</a>'.repeat(33) + '</d:multistatus>', '<d:multistatus xmlns:d="DAV:"><a></d:multistatus>', 'x'.repeat(1024 * 1024 + 1)]) {
    assert.throws(() => parseMultistatus(Buffer.from(xml), new URL(fake.url)), /Invalid/);
  }
  fake.hostileXml = '<!DOCTYPE x><x/>'; await assert.rejects(client.propfind('folder'), /Invalid/);
  assert.throws(() => new WebDavClient('http://192.0.2.1/dav', 'u', 'p'), /https/);
  console.log('WebDAV client tests passed');
} finally { await fake.close(); }

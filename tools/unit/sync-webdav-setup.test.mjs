import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { loadSync } from './sync-test-helpers.mjs';
import { startFakeWebDav } from './helpers/fake-webdav.mjs';

const { WebDavClient, probeWebDav } = await loadSync('sync-webdav-setup', ['webdav-client']);
const fake = await startFakeWebDav();
try {
  const client = new WebDavClient(fake.url, 'user', 'password');
  await probeWebDav(client);
  fake.ignoreIfNoneMatch = true;
  await assert.rejects(probeWebDav(client), /conditional create/);
  fake.ignoreIfNoneMatch = false;
  fake.ignoreIfMatch = true;
  await assert.rejects(probeWebDav(client), /conditional replacement/);
  fake.ignoreIfMatch = false;
  fake.ignoreOverwrite = true;
  await assert.rejects(probeWebDav(client), /MOVE Overwrite/);
} finally { await fake.close(); }


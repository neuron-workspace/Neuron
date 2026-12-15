import assert from 'node:assert/strict';
import { loadSync } from './sync-test-helpers.mjs';

const s = await loadSync('sync-fuzz', ['oauth-callback']);
const enc = new TextEncoder(), dec = new TextDecoder();
const device = s.generateDeviceKeys(), key = s.generateWorkspaceKey(), recovery = s.generateRecoveryKey();
const workspaceId = '12'.repeat(16), context = { workspaceId, epoch: 1 };
const expect = { workspaceId, signPublicKey: device.signPublicKey, workspaceKeyForEpoch: () => key };
const input = { ...context, seq: 1, body: { parents: [], seenVector: {}, epoch: 1, time: 1, changes: [], deviceOps: [] } };
const checkpoint = { ...input, body: { epoch: 1, tree: [], registry: [], covered: [], heads: [] } };
const blobKey = s.generateWorkspaceKey();
const hello = JSON.stringify({ v: 1, sid: '00'.repeat(16), step: 'hello', commit: '11'.repeat(32), label: 'device' });
const cases = [
  ['commit', s.encodeCommit(input, key, device), b => s.decodeCommit(b, expect), s.SyncFormatError],
  ['checkpoint', s.encodeCheckpoint(checkpoint, key, device), b => s.decodeCheckpoint(b, expect), s.SyncFormatError],
  ['envelope', s.encodeRecoveryEnvelope(key, context, recovery), b => s.openRecoveryEnvelope(b, context, recovery), s.SyncFormatError],
  ['device envelope', s.encodeDeviceEnvelope(key, context, { deviceId: device.deviceId, boxPublicKey: device.boxPublicKey }), b => s.openDeviceEnvelope(b, context, device), s.SyncFormatError],
  ['blob', s.encodeBlob(enc.encode('content'), blobKey), b => s.decodeBlob(b, blobKey), s.SyncFormatError],
  ['listing', enc.encode('{"names":[],"next":null}'), b => s.parseListingPage(b, '', undefined, undefined), Error],
  ['pairing', enc.encode(hello), b => s.parsePairingMessage(b), Error],
  ['callback', enc.encode('/callback?state=state&code=code'), b => s.parseCallback(dec.decode(b), 'state'), Error],
  ['path', enc.encode('notes/example.md'), b => s.unsafePath(dec.decode(b)), Error],
];
let seed = 0x5eed080d;
const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
for (const [name, original, decode, ErrorType] of cases) {
  assert.notEqual(decode(original), undefined, `${name} control`);
  for (let i = 0; i < 2000; i++) {
    const b = original.slice(0, i % 7 === 0 ? next() % original.length : original.length);
    if (b.length) b[next() % b.length] ^= 1 + next() % 255;
    try { assert.notEqual(decode(b), undefined, `${name} returned undefined`); }
    catch (error) { if (!(error instanceof ErrorType) || error instanceof assert.AssertionError) throw error; }
  }
  console.log(`sync-fuzz: ${name} 2000 mutations`);
}

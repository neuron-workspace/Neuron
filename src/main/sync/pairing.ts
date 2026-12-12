// Adding a device by comparing a short code (design §2.3), through `mailbox/`
// in the sync folder. Commit-then-reveal, so a party that controls the folder
// gets one guess at the 6-digit code instead of searching for a match:
//
//   new device  -> hello  { sid, commit = H(sid, boxPub, signPub, nNew), label }
//   old device  -> nonce  { sid, nOld, its deviceId }
//   new device  -> reveal { sid, boxPub, signPub, nNew }   (only after it saw the nonce)
//   both show   code = 6 digits of H(sid, new keys, old signPub, nNew, nOld)
//
// When the person confirms the codes match on the old device, it writes the
// new device a key envelope for every epoch and a signed `add` whose keys come
// from the verified reveal only. The new device, once its person confirmed the
// same code, checks that the `add` was signed by the device in the code before
// it trusts the workspace. Stateless: the nonces live in main between calls.
import { z } from 'zod';
import { concatBytes, decodeUtf8, fromHex, toHex, utf8 } from './codec';
import { encodeDeviceEnvelope, LIMITS, openDeviceEnvelope } from './format';
import { deriveDeviceId, parsePublicIdentity, serialisePublicIdentity, type DeviceKeys } from './keys';
import { readManifest, verifyRemote, type Credentials } from './remote';
import { sodium } from './sodium';
import { SyncError, type ObjectStore } from './types';

const MESSAGE_MAX = 2048;
const SESSION_LIMIT = 256;
const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const label = z.string().min(1).max(64).refine((l) => !/[\p{Cc}‪-‮⁦-⁩]/u.test(l));
const messageSchema = z.discriminatedUnion('step', [
  z.strictObject({ v: z.literal(1), sid: hex(16), step: z.literal('hello'), commit: hex(32), label }),
  z.strictObject({ v: z.literal(1), sid: hex(16), step: z.literal('nonce'), nonce: hex(32), deviceId: hex(16) }),
  z.strictObject({ v: z.literal(1), sid: hex(16), step: z.literal('reveal'), boxPub: hex(32), signPub: hex(32), nonce: hex(32) }),
  z.strictObject({ v: z.literal(1), sid: hex(16), step: z.literal('done') }),
]);
type Message = z.infer<typeof messageSchema>;
type Step<S extends Message['step']> = Extract<Message, { step: S }>;
export function parsePairingMessage(bytes: Uint8Array): Message {
  return messageSchema.parse(JSON.parse(decodeUtf8(bytes)));
}
interface Session { names: string[]; hello?: Step<'hello'>; nonce?: Step<'nonce'>; reveal?: Step<'reveal'>; done?: Step<'done'> }

/** Both sides on one computer share one device identity: nothing to add. */
const SELF_PAIRING = 'That request comes from this computer. Pair from another device.';
const tampered = (): never => { throw new SyncError('alarm', 'The pairing messages were tampered with. Cancel and start again.'); };
const h = (...parts: Uint8Array[]) => sodium().crypto_generichash(32, concatBytes(...parts), null);

export function pairCommitment(sid: string, boxPub: string, signPub: string, nonce: string): string {
  return toHex(h(utf8('neuron-pair-commit-v1'), fromHex(sid, 16), fromHex(boxPub, 32), fromHex(signPub, 32), fromHex(nonce, 32)));
}

/** Six digits both screens show. Covers both devices' keys, the session and both nonces. */
export function pairCode(sid: string, newBoxPub: string, newSignPub: string, oldSignPub: string, newNonce: string, oldNonce: string): string {
  const d = h(utf8('neuron-pair-code-v1'), fromHex(sid, 16), fromHex(newBoxPub, 32), fromHex(newSignPub, 32),
    fromHex(oldSignPub, 32), fromHex(newNonce, 32), fromHex(oldNonce, 32));
  const n = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, '0');
}

async function post(store: ObjectStore, message: Message): Promise<void> {
  const parsed = messageSchema.parse(message);
  await store.putOnce(`mailbox/${toHex(sodium().randombytes_buf(16))}.m`, utf8(JSON.stringify(parsed)));
}

async function readAll(store: ObjectStore): Promise<Array<{ name: string; message: Message }>> {
  const names = (await store.list('mailbox/')).slice(0, SESSION_LIMIT);
  const out: Array<{ name: string; message: Message }> = [];
  for (const name of names) {
    const bytes = await store.get(name, MESSAGE_MAX);
    if (!bytes) continue;
    try { out.push({ name, message: parsePairingMessage(bytes) }); } catch { /* not ours to read */ }
  }
  return out;
}

/** One session's messages. Two of the same step in one session is tampering. */
async function session(store: ObjectStore, sid: string): Promise<Session> {
  const s: Session = { names: [] };
  for (const { name, message } of await readAll(store)) {
    if (message.sid !== sid) continue;
    s.names.push(name);
    if (s[message.step]) tampered();
    (s as unknown as Record<string, Message>)[message.step] = message;
  }
  return s;
}

/** Signing key of a device, from its discovery object; it must derive the id. */
async function signPubOf(store: ObjectStore, deviceId: string): Promise<string | null> {
  const bytes = await store.get(`devices/${deviceId}.json`, 512);
  if (!bytes) return null;
  const identity = parsePublicIdentity(decodeUtf8(bytes));
  if (identity.deviceId !== deviceId) tampered();
  return toHex(identity.signPublicKey);
}

async function writeDiscovery(store: ObjectStore, device: DeviceKeys): Promise<void> {
  const name = `devices/${device.deviceId}.json`;
  const ours = utf8(serialisePublicIdentity(device));
  if (await store.putOnce(name, ours) === 'exists') {
    const there = await store.get(name, 512);
    if (!there || decodeUtf8(there) !== decodeUtf8(ours)) tampered();
  }
}

// --- the new device ---------------------------------------------------------

export async function newDeviceHello(store: ObjectStore, device: DeviceKeys, deviceLabel: string, sid: string, nonce: string): Promise<void> {
  await readManifest(store); // a sync folder, not any folder
  await post(store, { v: 1, sid, step: 'hello', label: deviceLabel, commit: pairCommitment(sid, toHex(device.boxPublicKey), toHex(device.signPublicKey), nonce) });
}

export type NewDeviceStep =
  | { state: 'waiting' } | { state: 'cancelled' }
  | { state: 'compare'; code: string }
  | { state: 'added'; workspaceId: string; keys: Array<[number, string]> };

export async function newDeviceStep(store: ObjectStore, device: DeviceKeys, sid: string, nonce: string, confirmed: boolean): Promise<NewDeviceStep> {
  const s = await session(store, sid);
  const boxPub = toHex(device.boxPublicKey), signPub = toHex(device.signPublicKey);
  if (!s.hello) return { state: 'cancelled' };
  if (s.hello.commit !== pairCommitment(sid, boxPub, signPub, nonce)) tampered();
  if (!s.nonce) return { state: 'waiting' };
  if (s.nonce.deviceId === device.deviceId) throw new SyncError('workspace', SELF_PAIRING);
  const oldSignPub = await signPubOf(store, s.nonce.deviceId);
  if (!oldSignPub) return { state: 'waiting' };
  if (!s.reveal) {
    await writeDiscovery(store, device);
    await post(store, { v: 1, sid, step: 'reveal', boxPub, signPub, nonce });
  } else if (s.reveal.boxPub !== boxPub || s.reveal.signPub !== signPub || s.reveal.nonce !== nonce) tampered();
  const code = pairCode(sid, boxPub, signPub, oldSignPub, nonce, s.nonce.nonce);
  if (!confirmed) return { state: 'compare', code };

  // Confirmed here too: wait for the envelopes and the signed add, then check who added us.
  const workspaceId = await readManifest(store);
  const names = await store.list('keys/');
  const epochs = [...new Set(names.map((n) => /^keys\/([1-9][0-9]*)\//.exec(n)?.[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
  const keys = new Map<number, Uint8Array>();
  for (const epoch of epochs) {
    const bytes = await store.get(`keys/${epoch}/${device.deviceId}.env`, LIMITS.envelopeMax);
    if (!bytes) return { state: 'compare', code };
    keys.set(epoch, openDeviceEnvelope(bytes, { workspaceId, epoch }, device));
  }
  if (!keys.has(1)) return { state: 'compare', code };
  const credentials: Credentials = { workspaceId, keys };
  const view = await verifyRemote(store, credentials);
  const me = view.registry.get(device.deviceId);
  if (!me) return { state: 'compare', code };
  const adder = view.registry.get(s.nonce.deviceId);
  const addedBy = view.logs.find((l) => l.commit.body.deviceOps.some((op) => op.op === 'add' && op.deviceId === device.deviceId));
  if (!me.active || me.boxPub !== boxPub || me.signPub !== signPub || !adder || adder.signPub !== oldSignPub
    || addedBy?.commit.header.deviceId !== s.nonce.deviceId) tampered();
  for (const name of s.names) await store.remove(name);
  return { state: 'added', workspaceId, keys: [...keys].map(([e, k]) => [e, toHex(k)]) };
}

// --- the device that already syncs -----------------------------------------

/** Devices asking to join, newest sessions only once each. */
export async function pairRequests(store: ObjectStore): Promise<Array<{ sid: string; label: string }>> {
  const all = await readAll(store);
  const finished = new Set(all.filter((m) => m.message.step === 'done').map((m) => m.message.sid));
  const seen = new Set<string>();
  const out: Array<{ sid: string; label: string }> = [];
  for (const { message } of all) {
    if (message.step !== 'hello' || finished.has(message.sid) || seen.has(message.sid)) continue;
    seen.add(message.sid);
    out.push({ sid: message.sid, label: message.label });
  }
  return out;
}

export async function existingDeviceAccept(store: ObjectStore, device: DeviceKeys, sid: string, nonce: string): Promise<void> {
  const s = await session(store, sid);
  if (!s.hello) throw new SyncError('wait', 'That pairing request is gone');
  if (!s.nonce) await post(store, { v: 1, sid, step: 'nonce', nonce, deviceId: device.deviceId });
  else if (s.nonce.nonce !== nonce || s.nonce.deviceId !== device.deviceId) tampered();
}

export type ExistingDeviceStep = { state: 'waiting' } | { state: 'compare'; code: string; label: string; deviceId: string };

export async function existingDeviceStep(store: ObjectStore, device: DeviceKeys, sid: string, nonce: string): Promise<ExistingDeviceStep & { reveal?: Step<'reveal'> }> {
  const s = await session(store, sid);
  if (!s.hello || !s.nonce) throw new SyncError('wait', 'That pairing request is gone');
  if (s.nonce.nonce !== nonce || s.nonce.deviceId !== device.deviceId) tampered();
  if (!s.reveal) return { state: 'waiting' };
  // The reveal must open the commitment made before our nonce existed.
  if (pairCommitment(sid, s.reveal.boxPub, s.reveal.signPub, s.reveal.nonce) !== s.hello.commit) tampered();
  if (s.reveal.signPub === toHex(device.signPublicKey)) throw new SyncError('workspace', SELF_PAIRING);
  return {
    state: 'compare', label: s.hello.label, deviceId: deriveDeviceId(fromHex(s.reveal.signPub, 32)), reveal: s.reveal,
    code: pairCode(sid, s.reveal.boxPub, s.reveal.signPub, toHex(device.signPublicKey), s.reveal.nonce, nonce),
  };
}

/** After the person confirmed the codes: envelopes for every epoch, then the signed add. */
export async function existingDeviceApprove(
  store: ObjectStore, device: DeviceKeys, credentials: Credentials, sid: string, nonce: string,
  publish: (op: { op: 'add'; deviceId: string; boxPub: string; signPub: string; label: string }) => Promise<unknown>,
): Promise<{ deviceId: string }> {
  const step = await existingDeviceStep(store, device, sid, nonce);
  if (step.state !== 'compare' || !step.reveal) throw new SyncError('wait', 'The new device has not answered yet');
  // Before any envelope: a removed device must never receive a key again.
  const known = (await verifyRemote(store, credentials)).registry.get(step.deviceId);
  if (known && !known.active) throw new SyncError('workspace', 'That device was removed from sync and cannot be added again.');
  if (known && (known.boxPub !== step.reveal.boxPub || known.signPub !== step.reveal.signPub)) tampered();
  const recipient = { deviceId: step.deviceId, boxPublicKey: fromHex(step.reveal.boxPub, 32) };
  for (const [epoch, key] of credentials.keys) {
    await store.putOnce(`keys/${epoch}/${step.deviceId}.env`, encodeDeviceEnvelope(key, { workspaceId: credentials.workspaceId, epoch }, recipient));
  }
  await publish({ op: 'add', deviceId: step.deviceId, boxPub: step.reveal.boxPub, signPub: step.reveal.signPub, label: step.label });
  await post(store, { v: 1, sid, step: 'done' });
  return { deviceId: step.deviceId };
}

/** Either side gives up: the session's messages go. */
export async function cancelPairing(store: ObjectStore, sid: string): Promise<void> {
  for (const { name, message } of await readAll(store)) if (message.sid === sid) await store.remove(name);
}

// Main's side of the OneDrive, Dropbox and Neuron Server stores (P3c): checking
// the location the Settings window sends, and keeping OAuth tokens. Tokens live in
// <userData>/sync/credentials.json beside the S3 keys, wrapped by the OS keychain
// the same way; no keychain, no sign-in. They go to the sync process in memory,
// one access token at a time, and never to a page, a log or settings.json. A
// workspace's tokens are bound to the provider, client id and origins they were
// issued for: a store saved for anything else gets none.
// No electron import (D40): main passes in the codec and the browser opener.
import { randomUUID } from 'node:crypto';
import { decodeSecret, encodeSecret, noKeychainError, type EncryptedSecret, type SecretCodec } from '../secret-storage';
import { authorize, refresh, revoke, type ProviderConfig, type TokenStore, type Tokens } from './oauth';
import { driveProvider, dropboxProvider, graphProvider } from './rest-stores';
import { credentialIdOf, credentialsFileOf, describeS3, loadCredentialFile, parseS3Target } from './s3-setup';
import type { IssuedAccessToken } from './rpc';
import { writePrivate } from './state-store';
import { isLoopbackAddress, validatePinnedCertificate } from './sync-network';
import { SyncError, type NeuronServerStoreConfig, type OAuthStoreConfig, type PeerConfig, type PeerStoreConfig } from './types';
import { isIP } from 'node:net';
import * as path from 'node:path';
import type { StoreLocation } from './host';

const PIN = /^[A-Za-z0-9+/]{43}=$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STORE_NAMES = { graph: 'OneDrive', dropbox: 'Dropbox', drive: 'Google Drive' } as const;
const bad = (message: string) => new SyncError('workspace', message);
const record = (raw: unknown): Record<string, unknown> | null => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
const onlyKeys = (t: Record<string, unknown>, keys: string[]) => Object.keys(t).every((k) => keys.includes(k));

/** A local test server standing in for a provider: http to a loopback IP, nothing else. */
function loopbackUrl(value: unknown, originOnly: boolean): string {
  const refused = bad('Only a local test server may replace the provider address.');
  let url: URL;
  try { url = new URL(String(value)); } catch { throw refused; }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !isLoopbackAddress(host) || url.username || url.password || url.hash) throw refused;
  if (originOnly && (url.search || (url.pathname !== '/' && url.pathname !== ''))) throw refused;
  return originOnly ? url.origin : url.href;
}

/** The public client id the person typed, checked for its provider's shape. Never defaulted. */
export function parseClientId(kind: OAuthStoreConfig['kind'], raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (kind === 'graph' && !GUID.test(id)) throw bad('Enter the OneDrive app\'s client ID: the Application (client) ID of its Azure app registration, a GUID such as xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.');
  if (kind === 'dropbox' && !/^[a-z0-9]{8,64}$/i.test(id)) throw bad('Enter the Dropbox app\'s App key, from the Dropbox App Console.');
  if (kind === 'drive' && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(id)) throw bad('Enter the Google Drive app\'s OAuth client ID from the Google Cloud console, such as 1234-abcd.apps.googleusercontent.com.');
  return id;
}

/** OneDrive or Dropbox from the Settings window: kind and client id only. Saved configs may carry loopback test origins. */
export function parseOAuthTarget(raw: unknown, saved = false): OAuthStoreConfig {
  const t = record(raw);
  const keys = saved ? ['kind', 'clientId', 'apiOrigin', 'contentOrigin'] : ['kind', 'clientId'];
  if (!t || (t.kind !== 'graph' && t.kind !== 'dropbox' && t.kind !== 'drive') || !onlyKeys(t, keys)) throw bad('Not an OAuth store configuration.');
  const kind = t.kind;
  return {
    kind, clientId: parseClientId(kind, t.clientId),
    ...(t.apiOrigin !== undefined ? { apiOrigin: loopbackUrl(t.apiOrigin, true) } : {}),
    ...(t.contentOrigin !== undefined ? { contentOrigin: loopbackUrl(t.contentOrigin, true) } : {}),
  };
}

/** A Neuron Server: https, or http to this computer only; an optional certificate pin. */
export function parseNeuronTarget(raw: unknown): NeuronServerStoreConfig {
  const t = record(raw);
  if (!t || t.kind !== 'neuron' || !onlyKeys(t, ['kind', 'endpoint', 'spkiPin']) || typeof t.endpoint !== 'string' || (t.spkiPin !== undefined && typeof t.spkiPin !== 'string')) {
    throw bad('Not a Neuron Server configuration.');
  }
  let url: URL;
  try { url = new URL(t.endpoint.trim()); } catch { throw bad('Enter the Neuron server address, such as https://notes.example.com.'); }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw bad('The Neuron server address must be a plain origin such as https://notes.example.com.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isLoopbackAddress(host) || host === 'localhost'))) {
    throw bad('The Neuron server address must use https (http only for a server on this computer, such as http://127.0.0.1:8443).');
  }
  const spkiPin = ((t.spkiPin as string | undefined) ?? '').trim();
  if (spkiPin && !PIN.test(spkiPin)) throw bad('The certificate pin must be a base64 SHA-256 hash.');
  return { kind: 'neuron', endpoint: url.origin, ...(spkiPin ? { spkiPin } : {}) };
}

/** A saved peer store (P4a, no Settings UI yet): an absolute replica folder and pinned peers. */
export function parsePeerTarget(raw: unknown): PeerStoreConfig {
  const t = record(raw);
  if (!t || t.kind !== 'peer' || !onlyKeys(t, ['kind', 'replica', 'peers']) || typeof t.replica !== 'string' || !path.isAbsolute(t.replica)
    || !Array.isArray(t.peers) || t.peers.length > 16) throw bad('Not a peer sync configuration.');
  const peers = t.peers.map((raw): PeerConfig => {
    const p = record(raw);
    if (!p || !onlyKeys(p, ['host', 'port', 'deviceId', 'spki', 'certificatePem']) || typeof p.host !== 'string' || !(isIP(p.host) || /^[a-z0-9.-]{1,253}$/i.test(p.host))
      || !Number.isInteger(p.port) || (p.port as number) < 1 || (p.port as number) > 65535
      || typeof p.deviceId !== 'string' || !/^[0-9a-f]{32}$/.test(p.deviceId) || typeof p.spki !== 'string' || !PIN.test(p.spki)) throw bad('Not a peer sync configuration.');
    return { host: p.host, port: p.port as number, deviceId: p.deviceId, spki: p.spki, certificatePem: validatePinnedCertificate(p.certificatePem, p.spki) };
  });
  return { kind: 'peer', replica: path.resolve(t.replica), peers };
}

/** Dev builds only (main decides): loopback stand-ins for the token endpoints and the API, for the e2e tests. */
export interface OAuthOverrides { tokenUrl?: string; revokeUrl?: string; apiOrigin?: string; contentOrigin?: string }
export function parseOAuthOverrides(text: string): OAuthOverrides {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw bad('Invalid OAuth test override.'); }
  const t = record(raw);
  if (!t || !onlyKeys(t, ['tokenUrl', 'revokeUrl', 'apiOrigin', 'contentOrigin'])) throw bad('Invalid OAuth test override.');
  const out: OAuthOverrides = {};
  for (const key of ['tokenUrl', 'revokeUrl', 'apiOrigin', 'contentOrigin'] as const) {
    if (t[key] !== undefined) out[key] = loopbackUrl(t[key], key === 'apiOrigin' || key === 'contentOrigin');
  }
  return out;
}

/** A store location from the Settings window (S3, OneDrive, Dropbox or a Neuron Server), checked. */
export function parseStoreTarget(raw: unknown, overrides?: OAuthOverrides): Exclude<StoreLocation, string> {
  const kind = record(raw)?.kind;
  if (kind === 's3') return parseS3Target(raw);
  if (kind === 'neuron') return parseNeuronTarget(raw);
  if (kind === 'graph' || kind === 'dropbox' || kind === 'drive') {
    return { ...parseOAuthTarget(raw), ...(overrides?.apiOrigin ? { apiOrigin: overrides.apiOrigin } : {}), ...(overrides?.contentOrigin ? { contentOrigin: overrides.contentOrigin } : {}) };
  }
  throw bad('Not a sync store configuration.');
}

/** A saved store: `{kind:'folder', path}`, S3, OneDrive, Dropbox or a Neuron Server; a bare path (Phase 1) is a folder. Anything else: no sync. */
export function storeOf(saved: unknown): StoreLocation | null {
  if (typeof saved === 'string') return saved;
  const t = record(saved);
  try {
    if (t?.kind === 'folder') return typeof t.path === 'string' ? t.path : null;
    if (t?.kind === 's3') return parseS3Target(t, true);
    if (t?.kind === 'graph' || t?.kind === 'dropbox' || t?.kind === 'drive') return parseOAuthTarget(t, true);
    if (t?.kind === 'neuron') return parseNeuronTarget(t);
    if (t?.kind === 'peer') return parsePeerTarget(t);
  } catch { /* damaged: not synced, never guessed */ }
  return null;
}

/** The provider to sign in to and refresh with, built from what main holds. */
export function providerFor(config: OAuthStoreConfig, overrides?: OAuthOverrides): ProviderConfig {
  if (!config.clientId) throw new SyncError('state', 'Enter the app\'s client ID, then sign in.');
  const provider = (config.kind === 'graph' ? graphProvider : config.kind === 'drive' ? driveProvider : dropboxProvider)(config.clientId);
  return { ...provider, ...(overrides?.tokenUrl ? { tokenUrl: overrides.tokenUrl } : {}), ...(overrides?.revokeUrl ? { revokeUrl: overrides.revokeUrl } : {}) };
}

// --- tokens, in the `oauth` section of credentials.json, one entry per workspace.

interface TokenEntry extends OAuthStoreConfig { tokens: EncryptedSecret }
const metaOf = (c: OAuthStoreConfig): OAuthStoreConfig => ({
  kind: c.kind, clientId: c.clientId, ...(c.apiOrigin ? { apiOrigin: c.apiOrigin } : {}), ...(c.contentOrigin ? { contentOrigin: c.contentOrigin } : {}),
});
export const sameOAuthStore = (a: OAuthStoreConfig, b: OAuthStoreConfig) => JSON.stringify(metaOf(a)) === JSON.stringify(metaOf(b));
const tokenEntries = (userData: string) => {
  const file = loadCredentialFile(userData);
  const section = record(file.oauth);
  return { file, all: { ...(section ?? {}) } as Record<string, TokenEntry> };
};

export class OAuthTokens implements TokenStore {
  private issued: IssuedAccessToken | null = null;

  constructor(private readonly userData: string, private readonly codec: SecretCodec, private readonly workspaceKey: string, readonly config: OAuthStoreConfig) {}

  /** Which store this workspace is signed in to, read from the file alone: nothing is decrypted. */
  static signedIn(userData: string, workspaceKey: string): OAuthStoreConfig | null {
    try {
      const { all } = tokenEntries(userData);
      const id = credentialIdOf(workspaceKey);
      const entry = Object.hasOwn(all, id) ? all[id] : null;
      return entry && (entry.kind === 'graph' || entry.kind === 'dropbox' || entry.kind === 'drive') ? metaOf(entry) : null;
    } catch { return null; }
  }

  /** Refused without a keychain, before any browser opens. */
  writable(): void { if (!this.codec.available) throw new SyncError('state', noKeychainError(process.platform)); }

  async get(): Promise<Tokens | null> { return this.read(); }

  private read(): Tokens | null {
    const { all } = tokenEntries(this.userData);
    const id = credentialIdOf(this.workspaceKey);
    const entry = Object.hasOwn(all, id) ? all[id] : null;
    if (!entry || !sameOAuthStore(entry, this.config)) return null;
    const text = typeof entry.tokens === 'string' ? null : decodeSecret(entry.tokens, this.codec);
    if (!text) throw new SyncError('state', 'The sign-in could not be opened with this computer\'s keychain. Sign in again.');
    try {
      const t = JSON.parse(text) as Tokens;
      if (typeof t.accessToken === 'string' && t.accessToken && typeof t.tokenType === 'string') return t;
    } catch { /* below */ }
    throw new SyncError('state', 'The saved sign-in is damaged. Sign in again.');
  }

  private currentAccess(): IssuedAccessToken | null {
    const tokens = this.read();
    if (!tokens) {
      this.issued = null;
      return null;
    }
    if (this.issued?.accessToken !== tokens.accessToken) this.issued = { accessToken: tokens.accessToken, ref: randomUUID() };
    return this.issued;
  }

  async access(provider: ProviderConfig, staleRef?: string): Promise<IssuedAccessToken | null> {
    const current = this.currentAccess();
    if (current && current.ref === staleRef) {
      await refresh(provider, this);
      return this.currentAccess();
    }
    return current;
  }

  async set(tokens: Tokens): Promise<void> {
    this.writable();
    const { file, all } = tokenEntries(this.userData);
    all[credentialIdOf(this.workspaceKey)] = { ...metaOf(this.config), tokens: encodeSecret(JSON.stringify(tokens), this.codec) };
    writePrivate(credentialsFileOf(this.userData), { ...file, oauth: all });
    this.issued = null;
  }

  async delete(): Promise<void> {
    this.issued = null;
    const { file, all } = tokenEntries(this.userData);
    const id = credentialIdOf(this.workspaceKey);
    if (!Object.hasOwn(all, id)) return;
    delete all[id];
    writePrivate(credentialsFileOf(this.userData), { ...file, oauth: all });
  }
}

/** One store per workspace and sign-in, so concurrent 401s share one refresh (oauth.ts single flight). */
const tokenStores = new Map<string, OAuthTokens>();
export function tokenStoreFor(userData: string, codec: SecretCodec, workspaceKey: string, config: OAuthStoreConfig): OAuthTokens {
  const key = JSON.stringify([userData, workspaceKey, metaOf(config)]);
  let store = tokenStores.get(key);
  if (!store) { store = new OAuthTokens(userData, codec, workspaceKey, config); tokenStores.set(key, store); }
  return store;
}

/** A failed sign-in in plain words: never a code, a token or a provider's raw answer. */
function signInError(error: unknown, name: string): string {
  const message = error instanceof Error ? error.message : '';
  if (/timed out/.test(message)) return 'Sign-in timed out: the browser did not come back to Neuron. Try again.';
  if (message === 'Could not open the browser.' || message === 'OAuth listener failed.') return 'Neuron could not start the sign-in in your browser. Try again.';
  if (message === 'OAuth callback rejected.') return `${name} did not complete the sign-in: it was cancelled or refused in the browser. Check the app's client ID, then try again.`;
  return `${name} refused the sign-in. Check that the client ID is your app's own, then try again.`;
}

/** Sign in through the system browser (https only); the tokens go to `store`. */
export async function signIn(provider: ProviderConfig, store: OAuthTokens, openExternal: (url: string) => Promise<void> | void, timeoutMs = 5 * 60_000): Promise<void> {
  store.writable();
  const https = (value: string) => { try { return new URL(value).protocol === 'https:'; } catch { return false; } };
  if (!https(provider.authUrl)) throw new SyncError('workspace', 'Sign-in needs the provider\'s https address.');
  let tokens: Tokens;
  try {
    tokens = await authorize(provider, { timeoutMs, openBrowser: (url) => { if (!https(url)) throw new Error('Could not open the browser.'); return openExternal(url); } });
  } catch (error) {
    throw new SyncError('state', signInError(error, STORE_NAMES[store.config.kind]));
  }
  await store.set(tokens);
}

/** Sign out: revoke at the provider when it can, and forget the tokens here either way. False: the provider was not told. */
export async function signOut(userData: string, codec: SecretCodec, workspaceKey: string, overrides?: OAuthOverrides): Promise<boolean> {
  const config = OAuthTokens.signedIn(userData, workspaceKey);
  if (!config) return true;
  const store = tokenStoreFor(userData, codec, workspaceKey, config);
  try { await revoke(providerFor(config, overrides), store); return true; }
  catch { return false; }
  finally { await store.delete(); }
}

/**
 * HostDeps.oauthToken for one workspace: a token only for the store it signed in to.
 * A refused ref refreshes the token only while that ref is current.
 */
export async function oauthAccess(userData: string, codec: SecretCodec, workspaceKey: string, config: OAuthStoreConfig, staleRef?: string, overrides?: OAuthOverrides): Promise<IssuedAccessToken | null> {
  const signed = OAuthTokens.signedIn(userData, workspaceKey);
  if (!signed || !sameOAuthStore(signed, config)) return null;
  const store = tokenStoreFor(userData, codec, workspaceKey, signed);
  return store.access(providerFor(signed, overrides), staleRef);
}

/** A short, secret-free description for the Settings list. */
export function describeStore(store: Exclude<StoreLocation, string>): string {
  if (store.kind === 's3') return describeS3(store);
  if (store.kind === 'neuron') return `Neuron Server · ${new URL(store.endpoint).host}`;
  if (store.kind === 'peer') return `Peer-to-peer · ${store.peers.length} device${store.peers.length === 1 ? '' : 's'}`;
  return store.kind === 'drive' ? 'Google Drive (Neuron Sync folder)' : `${STORE_NAMES[store.kind]} (app folder)`;
}

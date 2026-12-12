import { decodeSecret, encodeSecret, type EncryptedSecret, type SecretCodec } from '../secret-storage';
import { credentialIdOf, credentialsFileOf, loadCredentialFile } from './s3-setup';
import { writePrivate } from './state-store';
import { validatePinnedCertificate } from './sync-network';

export interface WebDavTarget { url: string; spkiPin?: string; certificatePem?: string }
export interface WebDavCredentials { username: string; password: string }

/** Validate renderer input before it can become a network destination. */
export function parseWebDavTarget(raw: unknown, saved = false): WebDavTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid WebDAV settings.');
  const value = raw as Record<string, unknown>;
  const keys = saved ? ['url', 'spkiPin', 'certificatePem'] : ['url', 'spkiPin'];
  if (Object.keys(value).some(k => !keys.includes(k)) || typeof value.url !== 'string' || value.url.length > 4096 || (value.spkiPin !== undefined && typeof value.spkiPin !== 'string')) throw new Error('Invalid WebDAV settings.');
  let url: URL;
  try { url = new URL(value.url); } catch { throw new Error('Enter a valid WebDAV URL.'); }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) || url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) throw new Error('WebDAV requires an HTTPS URL without credentials, a query or a fragment.');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  const pin = value.spkiPin as string | undefined;
  if (pin !== undefined && !/^[A-Za-z0-9+/]{43}=$/.test(pin)) throw new Error('Invalid certificate pin.');
  // Plain http never checks a pin, so a pin there would be a promise nothing keeps.
  if (pin !== undefined && url.protocol !== 'https:') throw new Error('A certificate pin needs an HTTPS URL.');
  if (!pin && value.certificatePem !== undefined) throw new Error('A confirmed certificate pin is required.');
  const certificatePem = saved && pin ? validatePinnedCertificate(value.certificatePem, pin) : undefined;
  return { url: url.href, ...(pin ? { spkiPin: pin } : {}), ...(certificatePem ? { certificatePem } : {}) };
}

export function parseWebDavCredentials(raw: unknown): WebDavCredentials {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Enter a username and app password.');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(k => k !== 'username' && k !== 'password') || typeof value.username !== 'string' || typeof value.password !== 'string' || !value.username || !value.password || value.username.length > 1024 || value.password.length > 1024 || /[:\x00-\x1f\x7f]/.test(value.username) || /[\x00-\x1f\x7f]/.test(value.password)) throw new Error('Enter a valid username and app password.');
  return { username: value.username, password: value.password };
}

interface Entry { username: EncryptedSecret; password: EncryptedSecret; binding: string }
const bindingOf = (target: WebDavTarget) => JSON.stringify([target.url, target.spkiPin, target.certificatePem]);

/** Credentials are bound to the exact endpoint and certificate pin, and never exposed to a renderer. */
export class WebDavCredentialStore {
  constructor(private readonly userData: string, private readonly codec: SecretCodec) {}
  save(key: string, target: WebDavTarget, credentials: WebDavCredentials): void {
    const file = loadCredentialFile(this.userData);
    const entries = this.entries(file.webdav);
    entries[credentialIdOf(key)] = { username: encodeSecret(credentials.username, this.codec), password: encodeSecret(credentials.password, this.codec), binding: bindingOf(target) };
    file.webdav = entries;
    writePrivate(credentialsFileOf(this.userData), file);
  }
  get(key: string, target: WebDavTarget): WebDavCredentials | null {
    const entry = this.entries(loadCredentialFile(this.userData).webdav)[credentialIdOf(key)];
    if (!entry) return null;
    if (entry.binding !== bindingOf(target)) throw new Error('The saved WebDAV credentials belong to a different server or certificate.');
    if (typeof entry.username === 'string' || typeof entry.password === 'string') throw new Error('The saved WebDAV credentials are damaged.');
    const username = decodeSecret(entry.username, this.codec), password = decodeSecret(entry.password, this.codec);
    if (!username || !password) throw new Error('The saved WebDAV credentials could not be opened with this computer’s keychain.');
    return { username, password };
  }
  clear(key: string): void {
    const file = loadCredentialFile(this.userData), entries = this.entries(file.webdav);
    delete entries[credentialIdOf(key)];
    file.webdav = entries;
    writePrivate(credentialsFileOf(this.userData), file);
  }
  private entries(raw: unknown): Record<string, Entry> {
    if (raw === undefined) return {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The WebDAV credentials file is damaged.');
    return { ...raw as Record<string, Entry> };
  }
}

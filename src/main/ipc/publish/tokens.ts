import * as path from 'node:path';
import { decodeSecret, encodeSecret, type SecretCodec } from '../../secret-storage';
import { readPrivate, writePrivate } from '../../sync/state-store';

export function s3Credentials(secret: string | null) {
  const value = JSON.parse(secret ?? 'null');
  const valid = (field: unknown) => typeof field === 'string' && field.length > 0 && field.length <= 1024 && !/\s/.test(field);
  if (!value || !valid(value.accessKeyId) || !valid(value.secretAccessKey) || (value.sessionToken !== undefined && !valid(value.sessionToken))) throw new Error('Publish credentials are invalid.');
  return { accessKeyId: value.accessKeyId, secretAccessKey: value.secretAccessKey, ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}) };
}

/** Publish credentials are independent of sync credentials and never returned to the renderer. */
export class PublishTokenStore {
  private readonly file: string;
  constructor(userData: string, private readonly codec: SecretCodec) { this.file = path.join(userData, 'publish', 'tokens.json'); }
  private key(kind: string): string {
    if (!['cloudflare', 'netlify', 'vercel', 's3'].includes(kind)) throw new Error('Invalid publish provider.');
    return kind;
  }
  private load(): Record<string, unknown> {
    const saved = readPrivate(this.file);
    if (saved === null) return {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Publish token file is damaged.');
    return { ...saved };
  }
  save(kind: string, token: string): void {
    const key = this.key(kind);
    if (!token || token.length > 4096) throw new Error('Invalid publish token.');
    if (key === 's3') token = JSON.stringify(s3Credentials(token));
    else if (/\s/.test(token)) throw new Error('Invalid publish token.');
    const saved = this.load();
    saved[key] = encodeSecret(token, this.codec);
    writePrivate(this.file, saved);
  }
  get(kind: string): string | null {
    const saved = this.load()[this.key(kind)];
    if (typeof saved === 'string') throw new Error('Publish token file is damaged.');
    return decodeSecret(saved, this.codec);
  }
  clear(kind: string): void {
    const key = this.key(kind), saved = this.load();
    if (Object.hasOwn(saved, key)) { delete saved[key]; writePrivate(this.file, saved); }
  }
}

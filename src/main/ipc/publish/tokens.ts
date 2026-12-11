import * as path from 'node:path';
import { decodeSecret, encodeSecret, type SecretCodec } from '../../secret-storage';
import { readPrivate, writePrivate } from '../../sync/state-store';
import { parseEndpoint } from '../../sync/sync-network';
import { digest, kinds, type Kind } from './history';
import type { PublishTarget } from './targets';

type S3Target = Extract<PublishTarget, { kind: 's3' }>;
type TokenScope = Exclude<Kind, 's3'> | S3Target;
export const s3Location = (target: S3Target) => digest([parseEndpoint(target.endpoint).origin, target.bucket]);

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
  private key(scope: Kind | S3Target): string {
    if (scope && typeof scope === 'object' && scope.kind === 's3') return `s3-${s3Location(scope)}`;
    if (typeof scope === 'string' && scope !== 's3' && kinds.includes(scope)) return scope;
    throw new Error('Invalid publish provider.');
  }
  private load(): Record<string, unknown> {
    const saved = readPrivate(this.file);
    if (saved === null) return {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Publish token file is damaged.');
    return { ...saved };
  }
  save(scope: TokenScope, token: string): void {
    const key = this.key(scope);
    if (!token || token.length > 4096) throw new Error('Invalid publish token.');
    if (typeof scope === 'object') token = JSON.stringify(s3Credentials(token));
    else if (/\s/.test(token)) throw new Error('Invalid publish token.');
    const saved = this.load();
    saved[key] = encodeSecret(token, this.codec);
    if (typeof scope === 'object') delete saved.s3; // Old credentials cannot be assigned to an endpoint safely.
    writePrivate(this.file, saved);
  }
  get(scope: TokenScope): string | null {
    const saved = this.load()[this.key(scope)];
    if (typeof saved === 'string') throw new Error('Publish token file is damaged.');
    return decodeSecret(saved, this.codec);
  }
  clear(scope: TokenScope): void {
    const key = this.key(scope), saved = this.load();
    const changed = Object.hasOwn(saved, key) || (typeof scope === 'object' && Object.hasOwn(saved, 's3'));
    delete saved[key];
    if (typeof scope === 'object') delete saved.s3;
    if (changed) writePrivate(this.file, saved);
  }
}

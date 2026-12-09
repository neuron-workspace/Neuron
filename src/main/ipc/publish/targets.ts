import * as http from 'node:http';
import * as https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { blake3 } from '@noble/hashes/blake3';
import { createS3Target } from './s3-target';
import * as path from 'node:path';
import { readSafeSync } from '../../safe-fs';
import { isLoopbackAddress, parseEndpoint, pinnedAgents } from '../../sync/sync-network';
import { scanSecretLabels, type PublishPreview } from '../publish-stage';

export type PublishTarget =
  | { kind: 'cloudflare'; account: string; project: string }
  | { kind: 'netlify'; site: string }
  | { kind: 'vercel'; project: string; team?: string }
  | { kind: 's3'; endpoint: string; region: string; bucket: string; prefix?: string };
export interface Deployment { id: string; url: string; keys: string[] }
export interface TargetAdapter {
  testConnection(): Promise<void>;
  publish(preview: PublishPreview, progress?: (deployment: Deployment) => void): Promise<Deployment>;
  unpublish(deployment: Deployment): Promise<void>;
  close(): void;
}
const segment = (value: string) => {
  if (!value || value.length > 200 || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid publish target identifier.');
  return encodeURIComponent(value);
};

/** A test origin must be a literal loopback address; credentials never go to a configurable host. */
export function createTarget(target: PublishTarget, token: () => string | null, testOrigin?: string): TargetAdapter {
  if (!target || !['cloudflare', 'netlify', 'vercel', 's3'].includes(target.kind)) throw new Error('Invalid publish provider.');
  if (target.kind === 's3') return createS3Target(target, token, testOrigin, validatePreview);
  const origin = testOrigin ? parseEndpoint(testOrigin) : new URL(target.kind === 'cloudflare' ? 'https://api.cloudflare.com' : target.kind === 'netlify' ? 'https://api.netlify.com' : 'https://api.vercel.com');
  if (testOrigin && (origin.protocol !== 'http:' || !isLoopbackAddress(origin.hostname.replace(/^\[|\]$/g, '')))) throw new Error('Invalid test origin.');
  const agents = pinnedAgents(origin);
  const team = target.kind === 'vercel' && target.team ? `?teamId=${segment(target.team)}` : '';
  const targetId = segment(target.kind === 'netlify' ? target.site : target.project);
  const cfBase = target.kind === 'cloudflare' ? `/client/v4/accounts/${segment(target.account)}/pages/projects/${targetId}` : '';
  async function request(method: string, resource: string, body?: Buffer, headers: Record<string, string> = {}, uploadToken?: string): Promise<Record<string, unknown>> {
    let key: string | null;
    try { key = uploadToken ?? token(); } catch { throw new Error('Publish token is unavailable.'); }
    if (!key || /[\r\n]/.test(key)) throw new Error('Publish token is unavailable.');
    return new Promise((resolve, reject) => {
      const req = (origin.protocol === 'https:' ? https : http).request(new URL(resource, origin), {
        method, agent: origin.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent,
        headers: { ...headers, Authorization: `Bearer ${key}`, 'Content-Length': String(body?.length ?? 0) }, signal: AbortSignal.timeout(120_000),
      }, (res) => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 1024 * 1024) res.destroy(); else chunks.push(chunk); });
        res.on('error', () => reject(new Error('Publish request failed.')));
        res.on('end', () => {
          if (!res.complete || (res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) return reject(new Error('Publish request failed.'));
          try { const data: unknown = JSON.parse(Buffer.concat(chunks).toString() || '{}'); if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(); resolve(data as Record<string, unknown>); }
          catch { reject(new Error('Invalid publish response.')); }
        });
      });
      req.setTimeout(agents.idleMs, () => req.destroy());
      req.on('socket', socket => { if (!socket.connecting) return; const timer = setTimeout(() => req.destroy(), agents.connectMs); socket.once('connect', () => clearTimeout(timer)); socket.once('error', () => clearTimeout(timer)); });
      req.on('error', () => reject(new Error('Publish request failed.')));
      req.end(body);
    });
  }
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  return {
    async testConnection() {
      const result = await request('GET', target.kind === 'cloudflare' ? cfBase : target.kind === 'netlify' ? `/api/v1/sites/${targetId}` : `/v9/projects/${targetId}${team}`);
      if (target.kind === 'cloudflare' && result.success !== true) throw new Error('Publish request failed.');
    },
    async publish(preview, progress = () => {}) {
      const files = validatePreview(preview);
      if (target.kind === 'cloudflare') {
        const result = await request('GET', `${cfBase}/upload-token`);
        const jwt = (result.result as Record<string, unknown> | undefined)?.jwt;
        if (result.success !== true || typeof jwt !== 'string' || !jwt || /[\r\n]/.test(jwt)) throw new Error('Invalid publish response.');
        const assets = files.map(f => ({ ...f, hash: Buffer.from(blake3(Buffer.from(f.bytes.toString('base64') + path.extname(f.path).slice(1)))).toString('hex').slice(0, 32) }));
        const hashes = [...new Set(assets.map(f => f.hash))];
        const missing = await request('POST', '/client/v4/pages/assets/check-missing', json({ hashes }), { 'Content-Type': 'application/json' }, jwt);
        if (missing.success !== true || !Array.isArray(missing.result) || missing.result.some(h => typeof h !== 'string' || !hashes.includes(h))) throw new Error('Invalid publish response.');
        const partial: Deployment = { id: '', url: '', keys: [] };
        for (const hash of new Set(missing.result as string[])) {
          const f = assets.find(asset => asset.hash === hash)!;
          const upload = await request('POST', '/client/v4/pages/assets/upload', json([{ key: hash, value: f.bytes.toString('base64'), base64: true, metadata: { contentType: f.path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' } }]), { 'Content-Type': 'application/json' }, jwt);
          if (upload.success !== true) throw new Error('Publish request failed.');
          partial.keys.push(hash); progress({ ...partial, keys: [...partial.keys] });
        }
        const upsert = await request('POST', '/client/v4/pages/assets/upsert-hashes', json({ hashes }), { 'Content-Type': 'application/json' }, jwt);
        if (upsert.success !== true) throw new Error('Publish request failed.');
        const boundary = `neuron-${randomBytes(16).toString('hex')}`;
        const manifest = Object.fromEntries(assets.map(f => [`/${f.path}`, f.hash]));
        const form = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}\r\n--${boundary}--\r\n`);
        const deployment = await request('POST', `${cfBase}/deployments`, form, { 'Content-Type': `multipart/form-data; boundary=${boundary}` });
        const id = (deployment.result as Record<string, unknown> | undefined)?.id;
        if (deployment.success !== true || typeof id !== 'string') throw new Error('Invalid publish response.');
        const url = (deployment.result as Record<string, unknown>).url;
        const done = { id: segment(id), url: typeof url === 'string' ? url : '', keys: assets.map(f => f.path) }; progress(done);
        if (!done.url) throw new Error('Invalid publish response.');
        return done;
      }
      if (target.kind === 'netlify') {
        const digest = Object.fromEntries(files.map(f => [`/${f.path}`, f.sha]));
        const result = await request('POST', `/api/v1/sites/${targetId}/deploys`, json({ files: digest }), { 'Content-Type': 'application/json' });
        if (typeof result.id !== 'string' || !Array.isArray(result.required)) throw new Error('Invalid publish response.');
        const id = segment(result.id), required = new Set(result.required);
        const url = typeof result.ssl_url === 'string' ? result.ssl_url : typeof result.url === 'string' ? result.url : '';
        const partial: Deployment = { id, url, keys: [] }; progress({ ...partial, keys: [] });
        if ([...required].some(hash => typeof hash !== 'string' || !files.some(f => f.sha === hash))) throw new Error('Invalid publish response.');
        for (const hash of required) {
          const f = files.find(file => file.sha === hash)!;
          await request('PUT', `/api/v1/deploys/${id}/files/${f.path.split('/').map(encodeURIComponent).join('/')}`, f.bytes, { 'Content-Type': 'application/octet-stream' });
          partial.keys.push(f.path); progress({ ...partial, keys: [...partial.keys] });
        }
        if (!url) throw new Error('Invalid publish response.');
        const done = { id, url, keys: files.map(f => f.path) }; progress(done); return done;
      }
      const partial: Deployment = { id: '', url: '', keys: [] };
      for (const f of new Map(files.map(file => [file.sha, file])).values()) {
        await request('POST', `/v2/now/files${team}`, f.bytes, { 'Content-Type': 'application/octet-stream', 'x-vercel-digest': f.sha });
        partial.keys.push(f.sha); progress({ ...partial, keys: [...partial.keys] });
      }
      const result = await request('POST', `/v13/deployments${team}`, json({ name: target.project, project: target.project, target: 'production', files: files.map(f => ({ file: f.path, sha: f.sha, size: f.bytes.length })), projectSettings: { framework: null } }), { 'Content-Type': 'application/json' });
      if (typeof result.id !== 'string') throw new Error('Invalid publish response.');
      const url = typeof result.url === 'string' && result.url ? `https://${result.url.replace(/^https?:\/\//, '')}` : '';
      const done = { id: segment(result.id), url, keys: files.map(f => f.path) }; progress(done);
      if (!url) throw new Error('Invalid publish response.');
      return done;
    },
    async unpublish(deployment) {
      if (!deployment.id) return;
      const id = segment(deployment.id);
      const result = await request('DELETE', target.kind === 'cloudflare' ? `${cfBase}/deployments/${id}` : target.kind === 'netlify' ? `/api/v1/deploys/${id}` : `/v13/deployments/${id}${team}`);
      if (target.kind === 'cloudflare' && result.success !== true) throw new Error('Publish request failed.');
    },
    close() { agents.httpAgent.destroy(); agents.httpsAgent.destroy(); },
  };
}


function validatePreview(preview: PublishPreview): Array<{ path: string; bytes: Buffer; sha: string }> {
  if (preview.errors.length || !preview.files.length) throw new Error('The preview cannot be published.');
  if (preview.files.length > 20000 || preview.files.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024) throw new Error('The preview is too large.');
  const seen = new Set<string>();
  const files = preview.files.map(file => {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !(/\.html$/i.test(file.path) || file.path === '_headers' || file.path === 'vercel.json') || !file.path || file.path.includes('\\') || file.path.split('/').some(p => !p || p === '.' || p === '..') || seen.has(file.path.toLowerCase())) throw new Error('Invalid preview path.');
    seen.add(file.path.toLowerCase());
    const bytes = readSafeSync(preview.directory, path.join(preview.directory, file.path), 25 * 1024 * 1024);
    if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('The preview changed.');
    if (scanSecretLabels(bytes.toString('utf8')).length) throw new Error('The preview contains a secret.');
    return { path: file.path, bytes, sha: createHash('sha1').update(bytes).digest('hex') };
  });
  return files;
}

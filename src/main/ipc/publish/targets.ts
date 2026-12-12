import * as http from 'node:http';
import * as https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { blake3 } from '@noble/hashes/blake3';
import { createS3Target } from './s3-target';
import * as path from 'node:path';
import { readSafeSync } from '../../safe-fs';
import { isLoopbackAddress, parseEndpoint, pinnedAgents } from '../../sync/sync-network';
import { PUBLISH_BYTE_LIMIT, PUBLISH_FILE_LIMIT, scanSecretLabels, type PublishPreview } from '../publish-stage';

export type PublishTarget =
  | { kind: 'cloudflare'; account: string; project: string }
  | { kind: 'netlify'; site: string }
  | { kind: 'vercel'; project: string; team?: string }
  | { kind: 's3'; endpoint: string; region: string; bucket: string; prefix?: string; publicBase?: string };
export interface Deployment {
  id: string;
  url: string;
  /** Files or content hashes actually uploaded. An incomplete deploy can still have a provider id. */
  keys: string[];
  /** The final create was submitted, but its provider ID is still unknown. */
  attempt?: string;
  /** The one S3 write whose result could be unknown after an interruption. */
  pendingKey?: string;
  /** Older S3 logs used the configured prefix directly. */
  legacyPrefix?: boolean;
}
export interface TargetAdapter {
  testConnection(): Promise<void>;
  publish(preview: PublishPreview, progress?: (deployment: Deployment) => void, attempt?: string): Promise<Deployment>;
  findDeployment?(attempt: string): Promise<string | null>;
  unpublish(deployment: Deployment): Promise<void>;
  close(): void;
}
const segment = (value: string) => {
  if (typeof value !== 'string' || !value || value.length > 200 || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid publish target identifier.');
  return encodeURIComponent(value);
};
const cloudflareBranch = 'neuron-publish';
class PublishRequestRejected extends Error {}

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
  async function request(method: string, resource: string, body?: Buffer, headers: Record<string, string> = {}, uploadToken?: string, signal = AbortSignal.timeout(120_000)): Promise<Record<string, unknown>> {
    let key: string | null;
    try { key = uploadToken ?? token(); } catch { throw new Error('Publish token is unavailable.'); }
    if (!key || /[\r\n]/.test(key)) throw new Error('Publish token is unavailable.');
    return new Promise((resolve, reject) => {
      const req = (origin.protocol === 'https:' ? https : http).request(new URL(resource, origin), {
        method, agent: origin.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent,
        headers: { ...headers, Authorization: `Bearer ${key}`, 'Content-Length': String(body?.length ?? 0) }, signal,
      }, (res) => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) {
            reject(new Error('Publish request failed.'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.once('close', () => { if (!res.complete) reject(new Error('Publish request failed.')); });
        res.on('error', () => reject(new Error('Publish request failed.')));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (res.complete && method === 'DELETE' && status === 404) return resolve({ success: true });
          if (res.complete && [400, 401, 403, 404, 422].includes(status)) return reject(new PublishRequestRejected('Publish request failed.'));
          if (!res.complete || status < 200 || status >= 300) return reject(new Error('Publish request failed.'));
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
  async function finalize(resource: string, body: Buffer, contentType: string, partial: Deployment, attempt: string, progress: (deployment: Deployment) => void) {
    progress({ ...partial, attempt });
    try { return await request('POST', resource, body, { 'Content-Type': contentType }); }
    catch (error) {
      // An explicit rejection permits a retry. A transport error or server failure leaves the attempt unresolved.
      if (error instanceof PublishRequestRejected) progress(partial);
      throw error;
    }
  }
  async function ready(resource: string, initial: Record<string, unknown>, stateKey: string, active: string[], failed: string[]) {
    const deadline = Date.now() + 60_000;
    let result = initial;
    while (!active.includes(String(result[stateKey]))) {
      if (failed.includes(String(result[stateKey])) || Date.now() >= deadline) throw new Error('The provider did not finish the deployment.');
      await delay(1000);
      result = await request('GET', resource);
    }
    return result;
  }
  return {
    async testConnection() {
      const result = await request('GET', target.kind === 'cloudflare' ? cfBase : target.kind === 'netlify' ? `/api/v1/sites/${targetId}` : `/v9/projects/${targetId}${team}`);
      if (target.kind === 'cloudflare' && result.success !== true) throw new Error('Publish request failed.');
    },
    async publish(preview, progress = () => {}, attempt = randomBytes(16).toString('hex')) {
      const files = validatePreview(preview);
      if (target.kind === 'cloudflare') {
        const result = await request('GET', `${cfBase}/upload-token`);
        const jwt = (result.result as Record<string, unknown> | undefined)?.jwt;
        if (result.success !== true || typeof jwt !== 'string' || !jwt || /[\r\n]/.test(jwt)) throw new Error('Invalid publish response.');
        const assets = files.map(f => ({ ...f, hash: Buffer.from(blake3(Buffer.from(f.bytes.toString('base64') + path.extname(f.path).slice(1)))).toString('hex').slice(0, 32) }));
        const byHash = new Map(assets.map(f => [f.hash, f]));
        const hashes = [...byHash.keys()];
        const missing = await request('POST', '/client/v4/pages/assets/check-missing', json({ hashes }), { 'Content-Type': 'application/json' }, jwt);
        if (missing.success !== true || !Array.isArray(missing.result) || missing.result.some(h => typeof h !== 'string' || !byHash.has(h))) throw new Error('Invalid publish response.');
        // Uploaded assets are not served until a deployment names them, so a failure here only
        // records what was sent (by hash); there is no deployment to remove.
        const partial: Deployment = { id: '', url: '', keys: [] };
        for (const hash of new Set(missing.result as string[])) {
          const f = byHash.get(hash)!;
          const upload = await request('POST', '/client/v4/pages/assets/upload', json([{ key: hash, value: f.bytes.toString('base64'), base64: true, metadata: { contentType: f.path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' } }]), { 'Content-Type': 'application/json' }, jwt);
          if (upload.success !== true) throw new Error('Publish request failed.');
          partial.keys.push(hash);
          progress({ ...partial, keys: [...partial.keys] });
        }
        const upsert = await request('POST', '/client/v4/pages/assets/upsert-hashes', json({ hashes }), { 'Content-Type': 'application/json' }, jwt);
        if (upsert.success !== true) throw new Error('Publish request failed.');
        const boundary = `neuron-${randomBytes(16).toString('hex')}`;
        const manifest = Object.fromEntries(assets.map(f => [`/${f.path}`, f.hash]));
        // Deploy to a branch of our own so this does not replace the project's production site.
        const fields = { manifest: JSON.stringify(manifest), branch: cloudflareBranch, commit_message: attempt };
        const form = Buffer.from(Object.entries(fields).map(([name, value]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('') + `--${boundary}--\r\n`);
        const deployment = await finalize(`${cfBase}/deployments`, form, `multipart/form-data; boundary=${boundary}`, partial, attempt, progress);
        const id = (deployment.result as Record<string, unknown> | undefined)?.id;
        if (deployment.success !== true || typeof id !== 'string') throw new Error('Invalid publish response.');
        const url = (deployment.result as Record<string, unknown>).url;
        const done = { ...partial, id: segment(id), url: typeof url === 'string' ? url : '' }; progress(done);
        if (!done.url) throw new Error('Invalid publish response.');
        return done;
      }
      if (target.kind === 'netlify') {
        const digest = Object.fromEntries(files.map(f => [`/${f.path}`, f.sha]));
        const deploys = `/api/v1/sites/${targetId}/deploys`;
        const result = await request('POST', deploys, json({ files: digest, draft: true }), { 'Content-Type': 'application/json' });
        if (typeof result.id !== 'string') throw new Error('Invalid publish response.');
        const id = segment(result.id);
        // The deploy exists from here on: record it before uploading, so unpublish can delete it.
        const partial: Deployment = { id, url: '', keys: [] }; progress({ ...partial, keys: [] });
        const byHash = new Map(files.map(f => [f.sha, f]));
        if (!Array.isArray(result.required) || result.required.some(hash => typeof hash !== 'string' || !byHash.has(hash))) throw new Error('Invalid publish response.');
        for (const hash of new Set(result.required as string[])) {
          const f = byHash.get(hash)!;
          await request('PUT', `/api/v1/deploys/${id}/files/${f.path.split('/').map(encodeURIComponent).join('/')}`, f.bytes, { 'Content-Type': 'application/octet-stream' });
          partial.keys.push(f.path);
          progress({ ...partial, keys: [...partial.keys] });
        }
        const deployment = await ready(`${deploys}/${id}`, result, 'state', ['ready'], ['error', 'rejected', 'canceled']);
        if (typeof deployment.deploy_ssl_url !== 'string' || !deployment.deploy_ssl_url) throw new Error('Invalid publish response.');
        return { ...partial, url: deployment.deploy_ssl_url };
      }
      // Like Cloudflare assets, uploaded files are not served until a deployment names them.
      const partial: Deployment = { id: '', url: '', keys: [] };
      for (const f of new Map(files.map(file => [file.sha, file])).values()) {
        await request('POST', `/v2/now/files${team}`, f.bytes, { 'Content-Type': 'application/octet-stream', 'x-vercel-digest': f.sha });
        partial.keys.push(f.sha);
        progress({ ...partial, keys: [...partial.keys] });
      }
      const forceNew = team ? `${team}&forceNew=1` : '?forceNew=1';
      const body = json({ name: target.project, project: target.project, files: files.map(f => ({ file: f.path, sha: f.sha, size: f.bytes.length })), projectSettings: { framework: null }, meta: { neuronPublish: attempt } });
      const result = await finalize(`/v13/deployments${forceNew}`, body, 'application/json', partial, attempt, progress);
      if (typeof result.id !== 'string') throw new Error('Invalid publish response.');
      const id = segment(result.id);
      progress({ ...partial, id });
      const deployment = await ready(`/v13/deployments/${id}${team}`, result, 'readyState', ['READY'], ['ERROR', 'CANCELED']);
      if (typeof deployment.url !== 'string' || !deployment.url) throw new Error('Invalid publish response.');
      return { ...partial, id, url: `https://${deployment.url.replace(/^https?:\/\//, '')}` };
    },
    async findDeployment(attempt) {
      const signal = AbortSignal.timeout(120_000);
      const get = (resource: string) => request('GET', resource, undefined, {}, undefined, signal);
      if (target.kind === 'cloudflare') {
        for (let page = 1; ; page++) {
          const result = await get(`${cfBase}/deployments?page=${page}&per_page=10`);
          if (result.success !== true || !Array.isArray(result.result)) throw new Error('Invalid publish response.');
          const match = result.result.find(d => d?.deployment_trigger?.metadata?.branch === cloudflareBranch
            && d.deployment_trigger.metadata.commit_message === attempt);
          if (match) return segment(match.id);
          const totalPages = (result.result_info as { total_pages?: number } | undefined)?.total_pages;
          if (!result.result.length || (totalPages === undefined ? result.result.length < 10 : page >= totalPages)) return null;
          if (page >= 100) throw new Error('Could not find the deployment within the provider lookup limit.');
        }
      }
      if (target.kind === 'vercel') {
        const query = new URLSearchParams(team.slice(1));
        query.set('projectId', target.project);
        query.set('limit', '20');
        for (let page = 1; ; page++) {
          const result = await get(`/v7/deployments?${query}`);
          if (!Array.isArray(result.deployments)) throw new Error('Invalid publish response.');
          const match = result.deployments.find(d => d?.meta?.neuronPublish === attempt);
          if (match) return segment(match.uid);
          const next = (result.pagination as { next?: number | null } | undefined)?.next;
          if (next == null) return null;
          if (!Number.isSafeInteger(next) || next <= 0 || (query.has('until') && next >= Number(query.get('until')))) throw new Error('Invalid publish response.');
          if (page >= 100) throw new Error('Could not find the deployment within the provider lookup limit.');
          query.set('until', String(next));
        }
      }
      return null;
    },
    async unpublish(deployment) {
      if (!deployment.id) return;
      const id = segment(deployment.id);
      const result = await request('DELETE', target.kind === 'cloudflare' ? `${cfBase}/deployments/${id}?force=true` : target.kind === 'netlify' ? `/api/v1/sites/${targetId}/deploys/${id}` : `/v13/deployments/${id}${team}`);
      if (target.kind === 'cloudflare' && result.success !== true) throw new Error('Publish request failed.');
    },
    close() { agents.httpAgent.destroy(); agents.httpsAgent.destroy(); },
  };
}


function validatePreview(preview: PublishPreview): Array<{ path: string; bytes: Buffer; sha: string }> {
  if (preview.errors.length || !preview.files.length) throw new Error('The preview cannot be published.');
  if (preview.files.length > 20000 || preview.files.reduce((sum, file) => sum + file.size, 0) > PUBLISH_BYTE_LIMIT) throw new Error('The preview is too large.');
  const seen = new Set<string>();
  const files = preview.files.map(file => {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !(/\.html$/i.test(file.path) || file.path === '_headers' || file.path === 'vercel.json') || !file.path || file.path.includes('\\') || file.path.split('/').some(p => !p || p === '.' || p === '..') || seen.has(file.path.toLowerCase())) throw new Error('Invalid preview path.');
    seen.add(file.path.toLowerCase());
    const bytes = readSafeSync(preview.directory, path.join(preview.directory, file.path), PUBLISH_FILE_LIMIT);
    if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('The preview changed.');
    if (scanSecretLabels(bytes.toString('utf8')).length) throw new Error('The preview contains a secret.');
    return { path: file.path, bytes, sha: createHash('sha1').update(bytes).digest('hex') };
  });
  return files;
}

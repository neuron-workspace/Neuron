import { DeleteObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { isLoopbackAddress, parseEndpoint, pinnedAgents } from '../../sync/sync-network';
import type { PublishPreview } from '../publish-stage';
import type { PublishTarget, TargetAdapter } from './targets';

type S3Target = Extract<PublishTarget, { kind: 's3' }>;
type PreviewFile = { path: string; bytes: Buffer; sha: string };

/** The returned keys are the deployment record to persist for unpublish. */
export function createS3Target(target: S3Target, token: () => string | null, testOrigin: string | undefined, validate: (preview: PublishPreview) => PreviewFile[]): TargetAdapter {
  const prefix = target.prefix ?? '';
  if (typeof target.bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(target.bucket) || typeof target.region !== 'string' || !/^[a-z0-9-]{1,64}$/.test(target.region) || typeof prefix !== 'string' || prefix.length > 256 || !/^(?:[A-Za-z0-9._-]+\/)*$/.test(prefix) || prefix.split('/').some(p => p === '.' || p === '..')) throw new Error('Invalid S3 publish target.');
  const endpoint = parseEndpoint(testOrigin ?? target.endpoint);
  if (testOrigin && (endpoint.protocol !== 'http:' || !isLoopbackAddress(endpoint.hostname.replace(/^\[|\]$/g, '')))) throw new Error('Invalid test origin.');
  const agents = pinnedAgents(endpoint);
  const client = new S3Client({
    credentials: async () => {
      try {
        const value = JSON.parse(token() ?? 'null');
        const valid = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/\s/.test(v);
        if (!value || !valid(value.accessKeyId) || !valid(value.secretAccessKey) || (value.sessionToken !== undefined && !valid(value.sessionToken))) throw new Error();
        return { accessKeyId: value.accessKeyId, secretAccessKey: value.secretAccessKey, ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}) };
      } catch { throw new Error('Publish credentials are unavailable.'); }
    },
    region: target.region, endpoint: endpoint.origin, forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 1,
    defaultsMode: 'standard', retryMode: 'standard', followRegionRedirects: false, useFipsEndpoint: false,
    useDualstackEndpoint: false, useAccelerateEndpoint: false, useArnRegion: false,
    disableS3ExpressSessionAuth: true, disableMultiregionAccessPoints: true, authSchemePreference: ['sigv4'],
    requestHandler: { httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent, connectionTimeout: agents.connectMs, requestTimeout: agents.idleMs, throwOnRequestTimeout: true },
  });
  const validPath = (p: string) => !!p && !p.includes('\\') && !p.split('/').some(part => !part || part === '.' || part === '..') && (/\.html$/i.test(p) || p === '_headers' || p === 'vercel.json');
  return {
    async testConnection() {
      try { await client.send(new HeadBucketCommand({ Bucket: target.bucket }), { abortSignal: AbortSignal.timeout(120_000) }); }
      catch { throw new Error('Publish request failed.'); }
    },
    async publish(preview, progress = () => {}) {
      const files = validate(preview);
      const keys: string[] = [];
      const deployment = { id: randomBytes(16).toString('hex'), url: new URL(`${encodeURIComponent(target.bucket)}/${prefix.split('/').map(encodeURIComponent).join('')}index.html`, `${endpoint.origin}/`).href, keys }; 
      try {
        for (const file of files) {
          const key = prefix + file.path;
          await client.send(new PutObjectCommand({ Bucket: target.bucket, Key: key, Body: file.bytes, ContentLength: file.bytes.length, ContentType: file.path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }), { abortSignal: AbortSignal.timeout(120_000) });
          keys.push(key); progress({ ...deployment, keys: [...keys] });
        }
      } catch { throw new Error('Publish request failed.'); }
      return deployment;
    },
    async unpublish(deployment) {
      if (!deployment || !/^[a-f0-9]{32}$/.test(deployment.id) || !Array.isArray(deployment.keys) || !deployment.keys.length || deployment.keys.length > 20000 || new Set(deployment.keys).size !== deployment.keys.length || deployment.keys.some(key => typeof key !== 'string' || !key.startsWith(prefix) || !validPath(key.slice(prefix.length)))) throw new Error('Invalid publish deployment.');
      try { for (const key of deployment.keys) await client.send(new DeleteObjectCommand({ Bucket: target.bucket, Key: key }), { abortSignal: AbortSignal.timeout(120_000) }); }
      catch { throw new Error('Publish request failed.'); }
    },
    close() { client.destroy(); agents.httpAgent.destroy(); agents.httpsAgent.destroy(); },
  };
}

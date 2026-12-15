import { randomBytes } from 'node:crypto';
import { isLoopbackAddress, parseEndpoint, pinnedAgents } from '../../sync/sync-network';
import type { PublishPreview } from '../publish-stage';
import type { PublishTarget, TargetAdapter } from './targets';
import { s3Credentials } from './tokens';

type S3Target = Extract<PublishTarget, { kind: 's3' }>;
type PreviewFile = { path: string; bytes: Buffer; sha: string };

/** The returned keys are the deployment record to persist for unpublish. */
export function createS3Target(target: S3Target, token: () => string | null, testOrigin: string | undefined, validate: (preview: PublishPreview) => PreviewFile[]): TargetAdapter {
  const prefix = target.prefix ?? '';
  if (typeof target.bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(target.bucket) || typeof target.region !== 'string' || !/^[a-z0-9-]{1,64}$/.test(target.region) || typeof prefix !== 'string' || prefix.length > 256 || !/^(?:[A-Za-z0-9._-]+\/)*$/.test(prefix) || prefix.split('/').some(p => p === '.' || p === '..')) throw new Error('Invalid S3 publish target.');
  const endpoint = parseEndpoint(testOrigin ?? target.endpoint);
  if (testOrigin && (endpoint.protocol !== 'http:' || !isLoopbackAddress(endpoint.hostname.replace(/^\[|\]$/g, '')))) throw new Error('Invalid test origin.');
  const publicBase = target.publicBase ? new URL(target.publicBase) : null;
  if (publicBase && (publicBase.protocol !== 'https:' || publicBase.username || publicBase.password || publicBase.search || publicBase.hash || publicBase.href.length > 1024)) throw new Error('Invalid public bucket URL.');
  const agents = pinnedAgents(endpoint);
  let client: import('@aws-sdk/client-s3').S3Client | undefined;
  async function connect() {
    // Validating a saved target or opening Settings does not load the SDK.
    const sdk = await import('@aws-sdk/client-s3');
    client ??= new sdk.S3Client({
      credentials: async () => {
        try { return s3Credentials(token()); } catch { throw new Error('Publish credentials are unavailable.'); }
      },
      region: target.region, endpoint: endpoint.origin, forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 1,
      defaultsMode: 'standard', retryMode: 'standard', followRegionRedirects: false, useFipsEndpoint: false,
      useDualstackEndpoint: false, useAccelerateEndpoint: false, useArnRegion: false,
      disableS3ExpressSessionAuth: true, disableMultiregionAccessPoints: true, authSchemePreference: ['sigv4'],
      requestHandler: { httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent, connectionTimeout: agents.connectMs, requestTimeout: agents.idleMs, throwOnRequestTimeout: true },
    });
    return { client, sdk };
  }
  const validPath = (p: string) => !!p && !p.includes('\\') && !p.split('/').some(part => !part || part === '.' || part === '..') && (/\.html$/i.test(p) || p === '_headers' || p === 'vercel.json');
  return {
    async testConnection() {
      try {
        const { client, sdk } = await connect();
        await client.send(new sdk.HeadBucketCommand({ Bucket: target.bucket }), { abortSignal: AbortSignal.timeout(120_000) });
      } catch { throw new Error('Publish request failed.'); }
    },
    async publish(preview, progress = () => {}) {
      const files = validate(preview);
      if (!publicBase && /\.r2\.cloudflarestorage\.com$/i.test(endpoint.hostname)) throw new Error('Set the public bucket URL before publishing to R2.');
      const page = files.find(f => f.path === 'index.html') ?? files.find(f => f.path.endsWith('.html')) ?? files[0];
      const id = randomBytes(16).toString('hex');
      const destination = `${prefix}${id}/`;
      const base = publicBase ? `${publicBase.href.replace(/\/$/, '')}/` : `${endpoint.origin}/${target.bucket}/`;
      const url = new URL((destination + page.path).split('/').map(encodeURIComponent).join('/'), base).href;
      const keys: string[] = [];
      const previewKey = destination + page.path;
      const { client, sdk } = await connect();
      for (const file of files) {
        const key = destination + file.path;
        // A lost response can leave this one object behind. Its unique deployment prefix makes
        // retrying cleanup safe even if the PUT never arrived.
        progress({ id, url: keys.includes(previewKey) ? url : '', keys: [...keys], pendingKey: key });
        try {
          await client.send(new sdk.PutObjectCommand({ Bucket: target.bucket, Key: key, Body: file.bytes, ContentLength: file.bytes.length, ContentType: file.path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }), { abortSignal: AbortSignal.timeout(120_000) });
        } catch { throw new Error('Publish request failed.'); }
        keys.push(key);
        progress({ id, url: keys.includes(previewKey) ? url : '', keys: [...keys] });
      }
      return { id, url, keys };
    },
    async unpublish(deployment) {
      if (!deployment || !/^[a-f0-9]{32}$/.test(deployment.id) || !Array.isArray(deployment.keys)) throw new Error('Invalid publish deployment.');
      const keys = deployment.pendingKey === undefined ? deployment.keys : [...deployment.keys, deployment.pendingKey];
      const directory = deployment.legacyPrefix ? prefix : `${prefix}${deployment.id}/`;
      if (keys.length > 20000 || new Set(keys).size !== keys.length || keys.some(key => typeof key !== 'string' || !key.startsWith(directory) || !validPath(key.slice(directory.length)))) throw new Error('Invalid publish deployment.');
      try {
        const { client, sdk } = await connect();
        for (const key of keys) await client.send(new sdk.DeleteObjectCommand({ Bucket: target.bucket, Key: key }), { abortSignal: AbortSignal.timeout(120_000) });
      } catch { throw new Error('Publish request failed.'); }
    },
    close() { client?.destroy(); agents.httpAgent.destroy(); agents.httpsAgent.destroy(); },
  };
}

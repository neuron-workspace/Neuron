import * as http from 'node:http';
import * as https from 'node:https';
import { pinnedAgents } from './sync-network';

export async function postForm(endpoint: string, form: URLSearchParams): Promise<Record<string, unknown>> {
  let url: URL;
  try {
    url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
  } catch { throw new Error('Invalid OAuth endpoint.'); }
  const agents = pinnedAgents(url);
  try {
    return await new Promise((resolve, reject) => {
      const body = form.toString();
      const request = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST', agent: url.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      }, response => {
        const chunks: Buffer[] = []; let size = 0;
        response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 65536) response.destroy(); else chunks.push(chunk); });
        response.on('error', () => reject(new Error('OAuth request failed.')));
        response.on('end', () => {
          let data: Record<string, unknown>;
          try { data = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { reject(new Error('OAuth response was invalid.')); return; }
          if (!data || typeof data !== 'object' || Array.isArray(data)) { reject(new Error('OAuth response was invalid.')); return; }
          if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300 || data.error) { reject(new Error(data.error === 'invalid_grant' ? 'OAuth grant is invalid or expired.' : 'OAuth request failed.')); return; }
          resolve(data);
        });
      });
      request.on('error', () => reject(new Error('OAuth request failed.')));
      request.end(body);
    });
  } finally { agents.httpAgent.destroy(); agents.httpsAgent.destroy(); }
}

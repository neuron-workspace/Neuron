import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export function parseCallback(target: string, state: string): string | null {
  if (!target.startsWith('/callback?') || target.includes('#')) return null;
  const query = target.slice('/callback?'.length);
  if (/%(?![\da-fA-F]{2})/.test(query)) return null;
  const params = new URLSearchParams(query);
  if (params.getAll('state').length !== 1 || params.get('state') !== state ||
      params.getAll('code').length !== 1 || !params.get('code') || params.has('error')) return null;
  return params.get('code');
}

export async function receiveCode(state: string, timeoutMs: number, open: (redirect: string) => Promise<void>, port = 0): Promise<{ code: string; redirect: string }> {
  return new Promise((resolve, reject) => {
    let settled = false, redirect = '';
    const server = createServer((req, res) => {
      const hosts = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host');
      const navigation = req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      const code = !settled && redirect && hosts.length === 1 && req.method === 'GET' && req.headers.host === new URL(redirect).host &&
        !req.headers.origin && (navigation || !req.headers['sec-fetch-site']?.match(/^(cross-site|same-site)$/))
        ? parseCallback(req.url ?? '', state) : null;
      res.writeHead(code ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'", Connection: 'close' });
      res.end(code ? 'You can close this tab.' : 'Authorization failed. You can close this tab.');
      finish(code ? undefined : new Error('OAuth callback rejected.'), code ?? undefined);
    });
    const timer = setTimeout(() => finish(new Error('OAuth authorization timed out.')), timeoutMs);
    function finish(error?: Error, code?: string) {
      if (settled) return;
      settled = true; clearTimeout(timer); server.close();
      if (error || !code) reject(error ?? new Error('OAuth authorization failed.'));
      else resolve({ code, redirect });
    }
    server.on('error', () => finish(new Error('OAuth listener failed.')));
    server.listen(port, '127.0.0.1', () => {
      if (settled) { server.close(); return; }
      redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      Promise.resolve().then(() => open(redirect)).catch(() => finish(new Error('Could not open the browser.')));
    });
  });
}

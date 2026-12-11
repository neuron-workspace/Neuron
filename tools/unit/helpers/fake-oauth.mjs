import http from 'node:http';
import { createHash } from 'node:crypto';

export async function startFakeOAuth() {
  const fake = { challenge: '', redirect: '', refreshes: 0, invalid: false, refreshToken: 'refresh-secret', accessToken: 'access-secret', revoked: false };
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const p = new URLSearchParams(body);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/revoke') { fake.revoked = true; res.end('{}'); return; }
    if (fake.invalid) { res.statusCode = 400; res.end(JSON.stringify({ error: 'invalid_grant', detail: 'code-secret refresh-secret' })); return; }
    // Set `clientId` to refuse any other app, as a provider does (invalid_client).
    if ((fake.clientId && p.get('client_id') !== fake.clientId) || (fake.clientSecret && p.get('client_secret') !== fake.clientSecret)) {
      res.statusCode = 401; res.end(JSON.stringify({ error: 'invalid_client', detail: 'code-secret' })); return;
    }
    if (p.get('grant_type') === 'authorization_code') {
      const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
      if (challenge !== fake.challenge || p.get('redirect_uri') !== fake.redirect || p.get('code') !== 'code-secret') { res.statusCode = 400; res.end('{}'); return; }
    } else {
      fake.refreshes++;
      if (p.get('refresh_token') !== fake.refreshToken) { res.statusCode = 400; res.end('{"error":"invalid_grant"}'); return; }
      fake.refreshToken = 'rotated-secret';
    }
    res.end(JSON.stringify({ access_token: fake.accessToken, refresh_token: fake.refreshToken, token_type: 'Bearer' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  fake.provider = { authUrl: `${base}/authorize`, tokenUrl: `${base}/token`, revokeUrl: `${base}/revoke`, clientId: 'public', scopes: ['sync'] };
  fake.capture = url => { const p = new URL(url).searchParams; fake.challenge = p.get('code_challenge'); fake.redirect = p.get('redirect_uri'); return p; };
  fake.close = () => new Promise(resolve => server.close(resolve));
  return fake;
}

import { createHash, randomBytes } from 'node:crypto';
import { receiveCode } from './oauth-callback';
import { postForm } from './oauth-network';

export interface ProviderConfig {
  authUrl: string; tokenUrl: string; revokeUrl?: string; scopes: string[]; clientId: string;
  extraAuthParams?: Record<string, string>;
  loopbackPort?: number;
  clientSecret?: string;
}
export interface Tokens { accessToken: string; refreshToken?: string; expiresIn?: number; tokenType: string; clientSecret?: string }
export interface TokenStore { get(): Promise<Tokens | null>; set(tokens: Tokens): Promise<void>; delete(): Promise<void> }
export class MemoryTokenStore implements TokenStore {
  private tokens: Tokens | null = null;
  async get(): Promise<Tokens | null> { return this.tokens && { ...this.tokens }; }
  async set(tokens: Tokens): Promise<void> { this.tokens = { ...tokens }; }
  async delete(): Promise<void> { this.tokens = null; }
}

function tokensFrom(data: Record<string, unknown>, previous?: Tokens): Tokens {
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.token_type !== 'string' || !data.token_type ||
      (data.refresh_token !== undefined && (typeof data.refresh_token !== 'string' || !data.refresh_token)) ||
      (data.expires_in !== undefined && (typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in < 0))) throw new Error('OAuth response was invalid.');
  return { accessToken: data.access_token, tokenType: data.token_type, refreshToken: data.refresh_token as string | undefined ?? previous?.refreshToken, expiresIn: data.expires_in as number | undefined,
    ...(previous?.clientSecret && { clientSecret: previous.clientSecret }) };
}
function authEndpoint(value: string): URL {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw new Error();
    return url;
  } catch { throw new Error('Invalid OAuth authorization endpoint.'); }
}
export async function authorize(provider: ProviderConfig, options: { openBrowser: (url: string) => Promise<void> | void; timeoutMs?: number }): Promise<Tokens> {
  const url = authEndpoint(provider.authUrl);
  const verifier = randomBytes(32).toString('base64url'), state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const result = await receiveCode(state, options.timeoutMs ?? 120_000, async redirect => {
    for (const [key, value] of Object.entries(provider.extraAuthParams ?? {})) url.searchParams.set(key, value);
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: provider.clientId, redirect_uri: redirect, scope: provider.scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' })) url.searchParams.set(key, value);
    await options.openBrowser(url.toString());
  }, provider.loopbackPort);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code: result.code, redirect_uri: result.redirect, client_id: provider.clientId, code_verifier: verifier });
  if (provider.clientSecret) form.set('client_secret', provider.clientSecret);
  const tokens = tokensFrom(await postForm(provider.tokenUrl, form));
  return provider.clientSecret ? { ...tokens, clientSecret: provider.clientSecret } : tokens;
}

const flights = new WeakMap<TokenStore, Promise<Tokens>>();
export function refresh(provider: ProviderConfig, store: TokenStore): Promise<Tokens> {
  const existing = flights.get(store); if (existing) return existing;
  const flight = (async () => {
    try {
      const previous = await store.get();
      if (!previous?.refreshToken) throw new Error('OAuth refresh token is unavailable.');
      const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: previous.refreshToken, client_id: provider.clientId });
      if (typeof previous.clientSecret === 'string' && previous.clientSecret) form.set('client_secret', previous.clientSecret);
      const tokens = tokensFrom(await postForm(provider.tokenUrl, form), previous);
      await store.set(tokens);
      return tokens;
    } catch (error) {
      if (error instanceof Error && /^OAuth (grant is invalid or expired|refresh token is unavailable|request failed|response was invalid)\.$/.test(error.message)) throw error;
      throw new Error('OAuth refresh failed.');
    }
  })();
  flights.set(store, flight);
  void flight.finally(() => { if (flights.get(store) === flight) flights.delete(store); }).catch(() => {});
  return flight;
}
/**
 * An OAuth store's `accessToken`: the stored token, or, given the token a 401
 * answered, a refreshed one (single flight). A caller that still holds an older
 * token gets the newer one without a second refresh.
 */
export function accessToken(provider: ProviderConfig, store: TokenStore): (stale?: string) => Promise<string> {
  return async (stale) => {
    const tokens = await store.get();
    if (!tokens) throw new Error('OAuth refresh token is unavailable.');
    if (stale === undefined || tokens.accessToken !== stale) return tokens.accessToken;
    return (await refresh(provider, store)).accessToken;
  };
}
export async function revoke(provider: ProviderConfig, store: TokenStore): Promise<void> {
  try {
    const tokens = await store.get();
    if (tokens && provider.revokeUrl) await postForm(provider.revokeUrl, new URLSearchParams({ token: tokens.refreshToken ?? tokens.accessToken, client_id: provider.clientId }));
    await store.delete();
  } catch { throw new Error('OAuth revocation failed.'); }
}

import { describe, it, expect, vi, afterEach } from 'vitest';
import { BrokerOAuthProvider, AUTH_SESSION_TTL_MS } from '../../src/auth/broker-provider.js';
import { InMemoryTokenStore } from '../../src/auth/token-store.js';
import { BrokerTokens } from '../../src/auth/tokens.js';
import type { EntraOIDCClient } from '../../src/auth/entra-oidc.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

const AUD = 'https://mcp.example.com/mcp';
const WRITE_ROLE = 'Writer';
const CLIENT: OAuthClientInformationFull = {
  client_id: 'c1',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
};

function makeEntra(roles: string[] = ['Writer']): EntraOIDCClient {
  return {
    buildAuthorizeUrl: vi.fn().mockReturnValue('https://login.microsoftonline.com/t/oauth2/v2.0/authorize?x=1'),
    exchangeCode: vi.fn().mockResolvedValue({ sub: 'user-7', username: 'bob@example.com', roles }),
  } as unknown as EntraOIDCClient;
}

function counterGenId(): () => string {
  let n = 0;
  return () => `id${n++}`;
}

function makeProvider(roles: string[] = ['Writer'], store = new InMemoryTokenStore(), sessionTtlMs?: number) {
  const tokens = new BrokerTokens('secret', AUD, ['mediawiki']);
  const entra = makeEntra(roles);
  return {
    provider: new BrokerOAuthProvider(store, entra, tokens, WRITE_ROLE, counterGenId(), undefined, sessionTtlMs),
    store,
    entra,
    tokens,
  };
}

/** Runs the full sign-in flow (authorize -> callback -> code exchange) and returns the issued tokens. */
async function signIn(sessionTtlMs?: number) {
  const { provider, store } = makeProvider(['Writer'], new InMemoryTokenStore(), sessionTtlMs);
  const redirect = vi.fn();
  await provider.authorize(CLIENT, authzParams as never, { redirect } as never);
  const { redirectTo } = await provider.handleUpstreamCallback('entra-code', 'id0');
  const brokerCode = new URL(redirectTo).searchParams.get('code')!;
  const issued = await provider.exchangeAuthorizationCode(CLIENT, brokerCode);
  return { provider, store, issued };
}

const authzParams = { redirectUri: 'https://claude.ai/api/mcp/auth_callback', state: 'cs', codeChallenge: 'claude-chal' };

describe('BrokerOAuthProvider', () => {
  it('registers a client with a generated id', async () => {
    const { provider, store } = makeProvider();
    const full = await provider.clientsStore.registerClient!({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    expect(full.client_id).toBe('id0');
    expect(await store.getClient('id0')).toBeDefined();
  });

  it('authorize stores a pending record and redirects to Entra', async () => {
    const { provider, entra } = makeProvider();
    const redirect = vi.fn();
    await provider.authorize(CLIENT, authzParams as never, { redirect } as never);
    expect(entra.buildAuthorizeUrl).toHaveBeenCalledWith('id0', expect.any(String));
    expect(redirect).toHaveBeenCalledWith('https://login.microsoftonline.com/t/oauth2/v2.0/authorize?x=1');
  });

  it('callback issues a write-capable token for a user with the write role', async () => {
    const { provider } = makeProvider(['Writer', 'OtherRole']);
    const redirect = vi.fn();
    await provider.authorize(CLIENT, authzParams as never, { redirect } as never);

    const { redirectTo } = await provider.handleUpstreamCallback('entra-code', 'id0');
    const url = new URL(redirectTo);
    expect(url.origin + url.pathname).toBe('https://claude.ai/api/mcp/auth_callback');
    expect(url.searchParams.get('state')).toBe('cs');
    const brokerCode = url.searchParams.get('code')!;

    expect(await provider.challengeForAuthorizationCode(CLIENT, brokerCode)).toBe('claude-chal');
    const issued = await provider.exchangeAuthorizationCode(CLIENT, brokerCode);
    const info = await provider.verifyAccessToken(issued.access_token);
    expect(info.extra?.sub).toBe('user-7');
    expect(info.extra?.username).toBe('bob@example.com');
    expect(info.extra?.canWrite).toBe(true);
  });

  it('issues a read-only token when the user lacks the write role', async () => {
    const { provider } = makeProvider(['SomeOtherRole']);
    const redirect = vi.fn();
    await provider.authorize(CLIENT, authzParams as never, { redirect } as never);
    const { redirectTo } = await provider.handleUpstreamCallback('entra-code', 'id0');
    const brokerCode = new URL(redirectTo).searchParams.get('code')!;
    const issued = await provider.exchangeAuthorizationCode(CLIENT, brokerCode);
    const info = await provider.verifyAccessToken(issued.access_token);
    expect(info.extra?.canWrite).toBe(false);
  });

  it('rejects an unknown authorization state', async () => {
    const { provider } = makeProvider();
    await expect(provider.handleUpstreamCallback('x', 'nope')).rejects.toThrow(/expired/);
  });

  it('rotates refresh tokens and preserves write capability', async () => {
    const { provider, store } = makeProvider();
    await store.saveRefresh({ token: 'old-rt', sub: 'user-7', username: 'bob', canWrite: true, clientId: 'c1', authExpiresAt: Date.now() + 3600000 });
    const issued = await provider.exchangeRefreshToken(CLIENT, 'old-rt');
    expect(issued.refresh_token).toBeTruthy();
    expect(issued.refresh_token).not.toBe('old-rt');
    const info = await provider.verifyAccessToken(issued.access_token);
    expect(info.extra?.canWrite).toBe(true);
    await expect(provider.exchangeRefreshToken(CLIENT, 'old-rt')).rejects.toThrow();
  });
});

describe('BrokerOAuthProvider: configurable session TTL', () => {
  afterEach(() => vi.useRealTimers());

  it('default configuration: a refresh before one hour works, a refresh after one hour is rejected', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const { provider, issued } = await signIn();

    vi.setSystemTime(start + 30 * 60 * 1000); // 30 minutes in: still within the hour
    const rotated = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token!);
    expect(rotated.refresh_token).toBeTruthy();

    vi.setSystemTime(start + AUTH_SESSION_TTL_MS + 1); // just past the one-hour deadline
    await expect(provider.exchangeRefreshToken(CLIENT, rotated.refresh_token!)).rejects.toThrow();
  });

  it('an 8-hour configured TTL allows a refresh two hours after sign-in without extending the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const eightHoursMs = 8 * 60 * 60 * 1000;
    const { provider, store, issued } = await signIn(eightHoursMs);

    vi.setSystemTime(start + 2 * 60 * 60 * 1000); // 2 hours in: past the default hour, within the 8-hour TTL
    const rotated = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token!);
    expect(rotated.refresh_token).toBeTruthy();

    const record = await store.peekRefresh(rotated.refresh_token!);
    expect(record?.authExpiresAt).toBe(start + eightHoursMs); // unchanged by rotation

    // In-memory store still honors the configured deadline just before it elapses...
    vi.setSystemTime(start + eightHoursMs - 1000);
    expect(await store.peekRefresh(rotated.refresh_token!)).toBeDefined();
  });

  it('an 8-hour configured TTL rejects a refresh attempted after 8 hours, and the store no longer has the record', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const eightHoursMs = 8 * 60 * 60 * 1000;
    const { provider, store, issued } = await signIn(eightHoursMs);

    // 7h59m: still within the 8-hour TTL — fails under the old fixed one-hour deadline.
    vi.setSystemTime(start + 7 * 60 * 60 * 1000 + 59 * 60 * 1000);
    const rotated = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token!);
    expect(rotated.refresh_token).toBeTruthy();

    vi.setSystemTime(start + eightHoursMs + 1);
    await expect(provider.exchangeRefreshToken(CLIENT, rotated.refresh_token!)).rejects.toThrow();
    expect(await store.peekRefresh(rotated.refresh_token!)).toBeUndefined();
  });

  it('access tokens issued under an 8-hour TTL still expire in at most 3600 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const eightHoursMs = 8 * 60 * 60 * 1000;
    const { provider, issued } = await signIn(eightHoursMs);
    expect(issued.expires_in).toBeLessThanOrEqual(3600);

    // 5 hours later: only reachable at all if the 8-hour TTL actually applies.
    vi.setSystemTime(start + 5 * 60 * 60 * 1000);
    const rotated = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token!);
    expect(rotated.expires_in).toBeGreaterThan(0);
    expect(rotated.expires_in).toBeLessThanOrEqual(3600);
  });

  it('an access token issued with less than 3600s of authorization left expires no later than the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const eightHoursMs = 8 * 60 * 60 * 1000;
    const { provider, issued } = await signIn(eightHoursMs);

    // Advance to within 30 minutes of the 8-hour deadline.
    vi.setSystemTime(start + eightHoursMs - 30 * 60 * 1000);
    const rotated = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token!);
    expect(rotated.expires_in).toBeGreaterThan(0);
    expect(rotated.expires_in).toBeLessThanOrEqual(1800);
  });

  it('with the new 600-second minimum, an authorization code can still be exchanged nine minutes after the callback, and is rejected ten minutes and one millisecond after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { provider, entra } = makeProvider(['Writer'], new InMemoryTokenStore(), 600_000);
    const redirect = vi.fn();
    const start = Date.now();

    await provider.authorize(CLIENT, authzParams as never, { redirect } as never);
    const goodState = (entra.buildAuthorizeUrl as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string;
    const goodCallback = await provider.handleUpstreamCallback('entra-code', goodState);
    const goodCode = new URL(goodCallback.redirectTo).searchParams.get('code')!;

    await provider.authorize(CLIENT, authzParams as never, { redirect } as never);
    const expiringState = (entra.buildAuthorizeUrl as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string;
    const expiringCallback = await provider.handleUpstreamCallback('entra-code', expiringState);
    const expiringCode = new URL(expiringCallback.redirectTo).searchParams.get('code')!;

    vi.setSystemTime(start + 9 * 60 * 1000); // 9 minutes after the callback: still within the 10-minute minimum
    const issued = await provider.exchangeAuthorizationCode(CLIENT, goodCode);
    expect(issued.access_token).toBeTruthy();

    vi.setSystemTime(start + 10 * 60 * 1000 + 1); // 10 minutes and 1ms after the callback: past the deadline
    await expect(provider.exchangeAuthorizationCode(CLIENT, expiringCode)).rejects.toThrow();
  });
});

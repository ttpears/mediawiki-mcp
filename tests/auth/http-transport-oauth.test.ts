import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { createHTTPServer } from '../../src/http-transport.js';
import { WikiRegistry } from '../../src/wiki-registry.js';
import { InMemoryTokenStore } from '../../src/auth/token-store.js';
import { BrokerTokens } from '../../src/auth/tokens.js';
import type { OAuthConfig } from '../../src/auth/config.js';
import type { EntraOIDCClient } from '../../src/auth/entra-oidc.js';

const JWT_SECRET = 'secret';
const AUD = 'https://mcp.example.com/mcp';

function makeConfig(overrides: Partial<OAuthConfig> = {}): OAuthConfig {
  return {
    publicUrl: 'https://mcp.example.com',
    issuerHost: 'mcp.example.com',
    tenantId: 't',
    clientId: 'cid',
    clientSecret: 'csecret',
    writeRole: 'Writer',
    redisUrl: 'redis://redis:6379',
    jwtSecret: JWT_SECRET,
    trustProxy: false,
    scopesSupported: ['mediawiki'],
    ...overrides,
  };
}

function initializeBody() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  };
}

describe('HTTP transport OAuth mode (Entra)', () => {
  let server: Server;

  beforeEach(async () => {
    const registry = new WikiRegistry();
    registry.addWiki({ name: 'Docs', baseUrl: 'https://docs.example.com' });
    const store = new InMemoryTokenStore();
    const entra = { buildAuthorizeUrl: vi.fn(), exchangeCode: vi.fn() } as unknown as EntraOIDCClient;
    server = await createHTTPServer(registry, 0, '127.0.0.1', { config: makeConfig(), store, entra });
  });

  afterEach(() => {
    server.close();
  });

  it('serves protected-resource metadata', async () => {
    const res = await request(server).get('/.well-known/oauth-protected-resource/mcp');
    expect(res.status).toBe(200);
    expect(res.body.authorization_servers).toBeTruthy();
  });

  it('rejects /mcp without a bearer token (401 + WWW-Authenticate)', async () => {
    const res = await request(server)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send(initializeBody());
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('oauth-protected-resource');
  });

  it('accepts /mcp initialize with a valid broker token', async () => {
    const token = await new BrokerTokens(JWT_SECRET, AUD, ['mediawiki']).signAccessToken('user-1', 'client-1', {
      username: 'alice@example.com',
      canWrite: true,
    });
    const res = await request(server)
      .post('/mcp')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .send(initializeBody());

    expect(res.status).not.toBe(401);
    expect(res.status).toBe(200);
    expect(res.headers['mcp-session-id']).toBeTruthy();
  });

  it('reports auth mode on /health', async () => {
    const res = await request(server).get('/health');
    expect(res.body.auth).toBe('oauth');
  });
});

/**
 * Exercises the real register -> authorize -> callback -> token chain mounted
 * by createHTTPServer's OAuth branch, through the exact BrokerOAuthProvider
 * instance it constructs (not a reconstructed one) — the only part of this
 * flow that's a test double is the Entra client itself, same as every other
 * test in this file. This is what proves oauth.config.sessionTtlMs, passed as
 * the provider's seventh constructor argument, actually reaches a live
 * sign-in rather than just being accepted and ignored.
 */
describe('HTTP transport OAuth mode: session TTL reaches the live provider', () => {
  const CLIENT_REDIRECT_URI = 'https://client.example/callback';
  const CODE_VERIFIER = 'v'.repeat(64);
  const CODE_CHALLENGE = createHash('sha256').update(CODE_VERIFIER).digest('base64url');

  let server: Server | undefined;

  afterEach(() => {
    vi.useRealTimers();
    server?.close();
    server = undefined;
  });

  /** Drives a full sign-in through the live HTTP endpoints and returns the issued refresh token. */
  async function completeSignIn(entra: EntraOIDCClient): Promise<string> {
    (entra.exchangeCode as ReturnType<typeof vi.fn>).mockResolvedValue({
      sub: 'user-ttl',
      username: 'ttl@example.com',
      roles: ['Writer'],
    });

    const registered = await request(server!)
      .post('/register')
      .send({ redirect_uris: [CLIENT_REDIRECT_URI], token_endpoint_auth_method: 'none' });
    expect(registered.status).toBe(201);
    const clientId = registered.body.client_id as string;

    const authRes = await request(server!)
      .get('/authorize')
      .query({
        client_id: clientId,
        redirect_uri: CLIENT_REDIRECT_URI,
        response_type: 'code',
        code_challenge: CODE_CHALLENGE,
        code_challenge_method: 'S256',
        state: 'client-state',
      });
    expect(authRes.status).toBe(302);
    const brokerState = (entra.buildAuthorizeUrl as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string;

    const callbackRes = await request(server!)
      .get('/callback')
      .query({ code: 'entra-fake-code', state: brokerState });
    expect(callbackRes.status).toBe(302);
    const brokerCode = new URL(callbackRes.headers.location).searchParams.get('code')!;

    const tokenRes = await request(server!)
      .post('/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: brokerCode,
        code_verifier: CODE_VERIFIER,
        redirect_uri: CLIENT_REDIRECT_URI,
      });
    expect(tokenRes.status).toBe(200);
    return tokenRes.body.refresh_token as string;
  }

  it('a configured OAUTH_SESSION_TTL_SECONDS (28800) reaches the live provider: authExpiresAt is sign-in time + 28800000ms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const registry = new WikiRegistry();
    registry.addWiki({ name: 'Docs', baseUrl: 'https://docs.example.com' });
    const store = new InMemoryTokenStore();
    const entra = { buildAuthorizeUrl: vi.fn().mockReturnValue('https://login.microsoftonline.com/t/oauth2/v2.0/authorize?x=1'), exchangeCode: vi.fn() } as unknown as EntraOIDCClient;
    server = await createHTTPServer(registry, 0, '127.0.0.1', { config: makeConfig({ sessionTtlMs: 28_800_000 }), store, entra });

    const start = Date.now();
    const refreshToken = await completeSignIn(entra);
    const record = await store.peekRefresh(refreshToken);
    expect(record?.authExpiresAt).toBe(start + 28_800_000);
  });

  it('an unset OAUTH_SESSION_TTL_SECONDS reaches the live provider as the default: authExpiresAt is sign-in time + 3600000ms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const registry = new WikiRegistry();
    registry.addWiki({ name: 'Docs', baseUrl: 'https://docs.example.com' });
    const store = new InMemoryTokenStore();
    const entra = { buildAuthorizeUrl: vi.fn().mockReturnValue('https://login.microsoftonline.com/t/oauth2/v2.0/authorize?x=1'), exchangeCode: vi.fn() } as unknown as EntraOIDCClient;
    server = await createHTTPServer(registry, 0, '127.0.0.1', { config: makeConfig(), store, entra });

    const start = Date.now();
    const refreshToken = await completeSignIn(entra);
    const record = await store.peekRefresh(refreshToken);
    expect(record?.authExpiresAt).toBe(start + 3_600_000);
  });
});

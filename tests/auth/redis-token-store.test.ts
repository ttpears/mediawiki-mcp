import { describe, it, expect, vi } from 'vitest';
import { RedisTokenStore, RedisLike } from '../../src/auth/redis-token-store.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

function fakeRedis() {
  const map = new Map<string, string>();
  const ttls = new Map<string, number>();
  const redis: RedisLike = {
    async get(k) { return map.get(k) ?? null; },
    async set(k, v, opts) { map.set(k, v); if (opts?.EX) ttls.set(k, opts.EX); return 'OK'; },
    async getDel(k) { const v = map.get(k) ?? null; map.delete(k); return v; },
  };
  return { redis, map, ttls };
}

const PREFIX = 'mediawiki-mcp.example.com';
const client: OAuthClientInformationFull = { client_id: 'c1', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] };

describe('RedisTokenStore', () => {
  it('namespaces keys by issuer host', async () => {
    const { redis, map } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.saveClient(client);
    expect([...map.keys()][0]).toBe('mediawiki-mcp.example.com:client:c1');
  });

  it('round-trips a client', async () => {
    const { redis } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.saveClient(client);
    expect(await store.getClient('c1')).toEqual(client);
    expect(await store.getClient('missing')).toBeUndefined();
  });

  it('pending/code/refresh are single-use via getDel and carry identity', async () => {
    const { redis } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.savePendingAuth({ brokerState: 's', clientId: 'c1', clientRedirectUri: 'u', clientCodeChallenge: 'ch', upstreamCodeVerifier: 'v', createdAt: 1 });
    expect((await store.takePendingAuth('s'))?.clientId).toBe('c1');
    expect(await store.takePendingAuth('s')).toBeUndefined();

    await store.saveRefresh({ token: 'rt', sub: 'u1', username: 'alice', canWrite: true, clientId: 'c1' });
    const r = await store.takeRefresh('rt');
    expect(r?.username).toBe('alice');
    expect(r?.canWrite).toBe(true);
    expect(await store.takeRefresh('rt')).toBeUndefined();
  });

  it('peekAuthCode does not consume; takeAuthCode does', async () => {
    const { redis } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.saveAuthCode({ code: 'ac', sub: 'u1', username: 'a', canWrite: false, clientId: 'c1', clientCodeChallenge: 'ch', createdAt: 1 });
    expect((await store.peekAuthCode('ac'))?.sub).toBe('u1');
    expect((await store.takeAuthCode('ac'))?.sub).toBe('u1');
    expect(await store.peekAuthCode('ac')).toBeUndefined();
  });

  it('applies TTLs to ephemeral records', async () => {
    const { redis, ttls } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.savePendingAuth({ brokerState: 's', clientId: 'c1', clientRedirectUri: 'u', clientCodeChallenge: 'ch', upstreamCodeVerifier: 'v', createdAt: 1 });
    expect(ttls.get('mediawiki-mcp.example.com:pending:s')).toBe(600);
  });

  it('expires DCR client registrations (90-day TTL, no unbounded growth)', async () => {
    const { redis, ttls } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.saveClient(client);
    expect(ttls.get('mediawiki-mcp.example.com:client:c1')).toBe(90 * 24 * 60 * 60);
  });

  it('never retains a rotated refresh beyond its original authorization deadline', async () => {
    const { redis, ttls } = fakeRedis();
    const store = new RedisTokenStore(redis, PREFIX);
    await store.saveRefresh({ token: 'rt', sub: 'u', username: 'u', canWrite: true, clientId: 'c', authExpiresAt: Date.now() + 30000 });
    expect(ttls.get(`${PREFIX}:refresh:rt`)).toBeLessThanOrEqual(30);
    expect((await store.peekRefresh('rt'))?.clientId).toBe('c');
    expect((await store.takeRefresh('rt'))?.clientId).toBe('c');
    expect(await store.peekRefresh('rt')).toBeUndefined();
  });

  it('retains a 45-day grant and uses the remaining lifetime after rotation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { redis, ttls } = fakeRedis();
      const store = new RedisTokenStore(redis, PREFIX);
      const daySeconds = 24 * 60 * 60;
      const start = Date.now();
      const record = { token: 'original', sub: 'u', username: 'u', canWrite: true, clientId: 'c',
        authExpiresAt: start + 45 * daySeconds * 1000 };
      await store.saveRefresh(record);
      expect(ttls.get(`${PREFIX}:refresh:original`)).toBe(45 * daySeconds);
      vi.setSystemTime(start + 32 * daySeconds * 1000);
      await store.saveRefresh({ ...record, token: 'rotated' });
      expect(ttls.get(`${PREFIX}:refresh:rotated`)).toBe(13 * daySeconds);
    } finally {
      vi.useRealTimers();
    }
  });
});

import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { WikiRegistry } from './wiki-registry.js';
import { WikiOrchestrator } from './wiki-orchestrator.js';
import { registerAllTools, SessionContext } from './tools/index.js';
import { VERSION } from './version.js';
import { OAuthConfig, isOAuthMode, loadOAuthConfig } from './auth/config.js';
import { TokenStore } from './auth/token-store.js';
import { EntraOIDCClient } from './auth/entra-oidc.js';
import { BrokerOAuthProvider } from './auth/broker-provider.js';
import type { JWTVerifyGetKey } from 'jose';
import { EntraServiceTokens } from './auth/service-tokens.js';
import { BrokerTokens } from './auth/tokens.js';
import { createBrokerRouter } from './auth/broker-router.js';
import { resolveTrustProxy } from './trust-proxy.js';
import { SessionRegistry, SessionRegistryOptions, DEFAULT_IDLE_TTL_MS, DEFAULT_MAX_SESSIONS, type Session } from './session-registry.js';

/** Dependencies that enable OAuth broker mode. When omitted, the server runs the
 *  unauthenticated header-based path used by LibreChat. */
export interface OAuthDeps {
  config: OAuthConfig;
  store: TokenStore;
  /** Entra OIDC client used to authenticate the connecting user. */
  entra: EntraOIDCClient;
  /** Verification keys for service callers' Entra tokens (tests); default: Entra's JWKS. */
  serviceKeys?: JWTVerifyGetKey;
}

export async function createHTTPServer(
  registry: WikiRegistry,
  port: number = 8009,
  host: string = 'localhost',
  oauth?: OAuthDeps,
  sessionOptions?: Partial<SessionRegistryOptions>
): Promise<Server> {
  const app = express();

  // Behind traefik: trust X-Forwarded-* so the OAuth rate limiter keys on the real
  // client IP, not the proxy's (otherwise all clients share one IP). Must be set
  // before the rate-limited auth router is mounted.
  if (oauth?.config.trustProxy) {
    // Single hop (traefik). Must be a number — boolean `true` trips
    // express-rate-limit's ERR_ERL_PERMISSIVE_TRUST_PROXY on the SDK's OAuth
    // endpoints. See src/trust-proxy.ts.
    app.set('trust proxy', resolveTrustProxy(true));
  }

  // Restrict accepted Host headers (localhost always allowed for healthchecks).
  if (oauth?.config.allowedHosts && oauth.config.allowedHosts.length > 0) {
    const allowed = new Set([...oauth.config.allowedHosts, 'localhost', '127.0.0.1']);
    app.use((req, res, next) => {
      const host = (req.headers.host ?? '').split(':')[0];
      if (!allowed.has(host)) {
        res.status(421).json({ error: 'misdirected_request' });
        return;
      }
      next();
    });
  }

  app.use(express.json());

  // A session id is bearer-equivalent, so logs carry only a prefix.
  const shortSid = (sid: string): string => `${sid.slice(0, 8)}...`;

  const sessions: SessionRegistry = new SessionRegistry({
    idleTtlMs: sessionOptions?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    maxSessions: sessionOptions?.maxSessions ?? DEFAULT_MAX_SESSIONS,
    sweepIntervalMs: sessionOptions?.sweepIntervalMs,
    onEvict: (id) => console.log(`[session] expired ${shortSid(id)} (idle) active=${sessions.size}`),
  });

  // MCP spec, Session Management: a request with an Mcp-Session-Id the server no
  // longer knows MUST get 404, the only signal that makes a client re-initialize.
  // 400 is reserved for a non-initialize request that carries no session id.
  function sessionNotFound(res: express.Response, sid: string): void {
    console.log(`[session] not found ${shortSid(sid)} -> 404 active=${sessions.size}`);
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
  }

  function missingSession(res: express.Response): void {
    res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Bad request: missing session id' },
      id: null,
    });
  }
  sessions.startSweep();

  // OAuth broker mode: mount auth-server endpoints and protect /mcp with bearer auth.
  let brokerTokens: BrokerTokens | undefined;
  if (oauth) {
    brokerTokens = new BrokerTokens(
      oauth.config.jwtSecret,
      `${oauth.config.publicUrl}/mcp`,
      oauth.config.scopesSupported
    );
    const serviceTokens = oauth.config.serviceRole
      ? new EntraServiceTokens({
        tenantId: oauth.config.tenantId,
        clientId: oauth.config.clientId,
        role: oauth.config.serviceRole,
        appIds: oauth.config.serviceAppIds,
      }, oauth.serviceKeys)
      : undefined;
    const provider = new BrokerOAuthProvider(
      oauth.store,
      oauth.entra,
      brokerTokens,
      oauth.config.writeRole,
      undefined,
      serviceTokens,
      oauth.config.sessionTtlMs
    );
    const { router, resourceMetadataUrl } = createBrokerRouter(oauth.config, provider);
    app.use(router);
    app.use('/mcp', requireBearerAuth({ verifier: provider, resourceMetadataUrl }));
  }

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mediawiki-mcp', version: VERSION, auth: oauth ? 'oauth' : 'none' });
  });

  /** Build the per-session SessionContext (per-user orchestrator in OAuth mode). */
  async function buildContext(req: express.Request): Promise<{ context: SessionContext; sub?: string }> {
    if (oauth) {
      const sub = req.auth?.extra?.sub as string | undefined;
      if (!sub) {
        throw new Error('Authenticated request is missing a subject');
      }
      // Entra authenticated the user; wiki actions run on the bot account (the
      // registry's per-wiki bot creds), attributed to the Entra user. Write tools
      // are gated by the user's Entra role (canWrite).
      const username = (req.auth?.extra?.username as string | undefined) ?? sub;
      const canWrite = req.auth?.extra?.canWrite === true;
      const orchestrator = new WikiOrchestrator(registry.clone());
      await orchestrator.initialize();
      return { context: { orchestrator, sessionUser: username, canWrite, canManageWikis: false }, sub };
    }

    const orchestrator = new WikiOrchestrator(registry.clone());
    await orchestrator.initialize();
    const rawUser = req.headers['x-user-username'] as string | undefined;
    return { context: { orchestrator, sessionUser: rawUser?.trim() || undefined } };
  }

  // Express 4 does not forward rejected async handlers to error middleware.
  // Keep this adapter while both Express 4 and 5 are supported.
  const asyncRoute = (
    handler: (req: express.Request, res: express.Response) => Promise<void>
  ): express.RequestHandler => (req, res, next) => {
    void handler(req, res).catch(next);
  };

  function ownsSession(req: express.Request, res: express.Response, session: Session): boolean {
    if (!oauth) return true;
    const auth = req.auth;
    if (!auth || auth.extra?.sub !== session.sub || auth.clientId !== session.clientId ||
        (auth.extra?.canWrite === true) !== session.context.canWrite) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Session identity or permissions changed; reinitialize the MCP session' },
        id: null,
      });
      return false;
    }
    return true;
  }

  app.post('/mcp', asyncRoute(async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    // Existing session — route to its transport
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (session) {
      if (!ownsSession(req, res, session)) return;
      if (!oauth) {
        const rawUser = req.headers['x-user-username'] as string | undefined;
        if (rawUser?.trim()) {
          session.context.sessionUser = rawUser.trim();
        }
      }
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    // New session — must be an initialize request
    if (!sessionId && isInitializeRequest(req.body)) {
      if (sessions.atCapacity()) {
        res.status(503).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Server has reached maximum session capacity' },
          id: null,
        });
        return;
      }

      let built: { context: SessionContext; sub?: string };
      try {
        built = await buildContext(req);
      } catch (err) {
        res.status(401).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: err instanceof Error ? err.message : 'Unauthorized' },
          id: null,
        });
        return;
      }
      const { context, sub } = built;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server, context, sub, clientId: req.auth?.clientId });
          console.log(`[session] init ${shortSid(id)} user=${context.sessionUser ?? '-'} write=${context.canWrite !== false} active=${sessions.size}`);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId && sessions.delete(transport.sessionId)) {
          console.log(`[session] closed ${shortSid(transport.sessionId)} active=${sessions.size}`);
        }
      };

      const server = new McpServer({
        name: 'mediawiki-mcp',
        version: VERSION,
      });

      registerAllTools(server, context);

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    if (sessionId) {
      sessionNotFound(res, sessionId);
      return;
    }
    missingSession(res);
  }));

  // GET — optional SSE stream for server-initiated notifications
  app.get('/mcp', asyncRoute(async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId) {
      missingSession(res);
      return;
    }
    const session = sessions.get(sessionId);
    if (session) {
      if (!ownsSession(req, res, session)) return;
      await session.transport.handleRequest(req, res);
    } else {
      sessionNotFound(res, sessionId);
    }
  }));

  // DELETE — session termination
  app.delete('/mcp', asyncRoute(async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId) {
      missingSession(res);
      return;
    }
    const session = sessions.get(sessionId);
    if (session) {
      if (!ownsSession(req, res, session)) return;
      await session.transport.handleRequest(req, res);
    } else {
      sessionNotFound(res, sessionId);
    }
  }));

  // Preserve OAuth endpoint responses; only MCP errors use JSON-RPC envelopes.
  const mcpErrorHandler: express.ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) {
      // An SSE response cannot be replaced. Express closes the failed stream.
      next(err);
      return;
    }
    // Body-parser errors already carry a client-error status. Do not turn invalid
    // JSON or an oversized body into a server failure or expose error details.
    const status = err?.status === 400 || err?.status === 413 ? err.status : 500;
    const parseError = err?.type === 'entity.parse.failed';
    const id = req.body?.id;
    res.status(status).json({
      jsonrpc: '2.0',
      error: {
        code: parseError ? -32700 : status === 500 ? -32603 : -32600,
        message: parseError ? 'Parse error' : status === 413 ? 'Request body too large' : status === 400 ? 'Invalid request' : 'Internal error',
      },
      id: typeof id === 'string' || typeof id === 'number' ? id : null,
    });
  };
  app.use('/mcp', mcpErrorHandler);

  return new Promise<Server>((resolve) => {
    const server = app.listen(port, host, () => {
      console.log(`MediaWiki MCP server v${VERSION} on http://${host}:${port}/mcp (auth: ${oauth ? 'oauth' : 'none'})`);
      resolve(server);
    });
    server.on('close', () => sessions.dispose());
  });
}

/**
 * Parses a positive-integer env var. Blank, non-numeric, zero, or negative
 * values fall back to undefined (letting the caller's `?? DEFAULT` apply)
 * instead of propagating NaN — `parseInt` returns NaN for non-numeric input,
 * and `NaN ?? DEFAULT` stays NaN since `??` only rescues null/undefined.
 */
export function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parses MEDIAWIKI_MCP_PORT to a valid TCP port, falling back to `fallback`
 * on blank, non-numeric, or out-of-range input instead of reaching
 * net.Server.listen() with NaN and crashing with an uncaught RangeError.
 * Unlike parsePositiveIntEnv, 0 is accepted — Node treats it as "assign any
 * free port," a legitimate value here rather than a malformed one.
 */
export function parsePortEnv(raw: string | undefined, fallback: number): number {
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}

export interface ResolvedServerConfig {
  registry: WikiRegistry;
  port: number;
  host: string;
  sessionOptions: Partial<SessionRegistryOptions>;
}

/**
 * Assembles createHTTPServer's non-OAuth config straight from env — the same
 * parsing the CLI entry point uses, extracted so it's directly testable
 * without binding a real socket.
 */
export function resolveServerConfig(env: Record<string, string | undefined>): ResolvedServerConfig {
  return {
    registry: WikiRegistry.fromEnvironment(env),
    port: parsePortEnv(env.MEDIAWIKI_MCP_PORT, 8009),
    host: env.MEDIAWIKI_MCP_HOST || 'localhost',
    sessionOptions: {
      idleTtlMs: parsePositiveIntEnv(env.MEDIAWIKI_SESSION_IDLE_TTL_MS),
      maxSessions: parsePositiveIntEnv(env.MEDIAWIKI_MAX_SESSIONS),
    },
  };
}

/** Builds and starts the HTTP server straight from env — the CLI entry point's real bootstrap path, exported so tests can exercise it directly. */
export async function startServerFromEnv(env: Record<string, string | undefined>): Promise<Server> {
  const { registry, port, host, sessionOptions } = resolveServerConfig(env);

  if (isOAuthMode(env)) {
    const config = loadOAuthConfig(env);
    let store: TokenStore;
    if (config.redisUrl) {
      const { createClient } = await import('redis');
      const redis = createClient({ url: config.redisUrl });
      redis.on('error', (err) => console.error('Redis error:', err));
      await redis.connect();
      const { RedisTokenStore } = await import('./auth/redis-token-store.js');
      store = new RedisTokenStore(redis, config.issuerHost);
    } else {
      console.warn(
        'REDIS_URL not set — using in-memory broker state. Single instance only; ' +
          'sessions are lost on restart and not shared across replicas. Set REDIS_URL for hosted deployments.'
      );
      const { InMemoryTokenStore } = await import('./auth/token-store.js');
      store = new InMemoryTokenStore();
    }
    const entra = new EntraOIDCClient(
      config.tenantId,
      config.clientId,
      config.clientSecret,
      `${config.publicUrl}/callback`
    );
    return createHTTPServer(registry, port, host, { config, store, entra }, sessionOptions);
  }

  return createHTTPServer(registry, port, host, undefined, sessionOptions);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void startServerFromEnv(process.env as Record<string, string | undefined>).catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

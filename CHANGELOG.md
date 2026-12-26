# Changelog

All notable changes to this project are documented here. The format is loosely
based on [Keep a Changelog](https://keepachangelog.com/), and the project follows
semantic versioning.

## [Unreleased]

## [2.7.1] - 2026-12-26

### Fixed
- Pass the revision you reviewed as `base_revision` to `update-page` to detect conflicting edits. Diff edits also check the source revision used to apply the patch.
- Stop automatically retrying writes when the wiki may have saved the change. Check the page, history or file before retrying.

### Changed
- Update the MCP SDK, Axios, jose, form-data, Hono and development dependencies.

## [2.7.0] - 2026-12-03

### Added
- Configure the Entra sign-in deadline with `OAUTH_SESSION_TTL_SECONDS`, from ten minutes to 45 days. The default is one hour. Refresh tokens inherit the original deadline.

### Changed
- Update Hono, its Node adapter, cross-spawn, Axios, jose, Redis and development dependencies.

## [2.6.0] - 2026-11-28

### Added
- Optional read-only access for service callers in OAuth mode. An Entra
  app-only access token for the connector's app is accepted when it carries the
  Application-type role named in `OAUTH_SERVICE_ROLE` and its client ID is in
  `OAUTH_SERVICE_APP_IDS`. Off unless both are set. Service callers never get
  write tools, and a user's Entra token is still refused; users sign in through
  the broker.

## [2.5.4] - 2026-10-31

### Security
- Isolate wiki registries and default selections per HTTP session. OAuth sessions
  expose only the operator-configured wiki farm and cannot add or remove wikis.
- Bind authorization codes and refresh tokens to their original OAuth client;
  validate the original redirect URI when supplied at code redemption. Invalid
  cross-client attempts do not consume the legitimate grant.
- Limit an Entra authorization to one hour, including every refresh rotation and
  its access tokens. Legacy refresh tokens require fresh sign-in. Expire and
  bound in-memory OAuth state and apply the authorization deadline to Redis
  refresh-token retention.
- Check session user, OAuth client, and permissions on POST, GET, and DELETE.
  Requests with changed permissions must reinitialize instead of reusing an old
  session's write capability.
- Restrict inline image requests and redirects to configured wiki origins or
  `MEDIAWIKI_IMAGE_ALLOWED_ORIGINS`. Bound decoded downloads to 5 MiB and a
  15-second total deadline; blocked images retain their metadata response.

### Upgrade notes
- Reconnect OAuth clients after upgrading. Reauthentication rechecks Entra roles
  at least hourly; changes may take up to the remaining authorization lifetime.
- Add trusted CDN origins explicitly if wiki images are hosted outside the wiki
  origin. New image restrictions do not change wiki read/write API requests.

## [2.5.3] - 2026-10-31

### Documentation
- Show explicit `.env` loading for local stdio and HTTP servers, explain bind
  addresses and health checks, and distinguish source-built Compose deployments
  from versioned published images.
- Add upgrade and troubleshooting guidance, correct the tool catalog and
  `update-page` parameters, and remove the outdated test count.
- Document synchronized version bumps, validation, protected release approval,
  verification of npm/GHCR/MCPB outputs, and recovery from partial publication.

## [2.5.2] - 2026-10-31

### Fixed
- HTTP transport failures now return a JSON-RPC internal error instead of
  Express's HTML error page. Responses that have already started streaming are
  closed without attempting to send a second response (#27, #38).
- Session expiry integration tests now control the clock instead of depending
  on short wall-clock sleeps, avoiding failures under parallel test load
  (#11, #26).

### Security
- Refresh runtime dependencies, including the MCP SDK, Express 5, Redis, jose,
  diff, and Zod, and the development toolchain since 2.5.1.
- Update transitive dependencies `@hono/node-server`, `body-parser`, `fast-uri`,
  `follow-redirects`, `ip-address`, and `qs` to clear all six remaining npm audit
  findings (two high and four moderate). Full and production-only audits report
  zero known vulnerabilities at release preparation.

### Changed
- Build, release, and container runtimes use Node.js 24 LTS. The declared minimum
  is corrected to Node.js 20 to match the existing Redis 6 and Hono adapter
  requirements; Node.js 18 is no longer advertised as supported.
- Update pinned GitHub Actions and keep the package and Claude plugin versions
  synchronized at 2.5.2. MCPB manifests inherit the package version at build time.

## [2.5.1] - 2026-10-04

### Fixed
- **An expired or unknown session answered 400, so clients never recovered.**
  Sessions live in memory and are reclaimed after 30 minutes idle (and on every
  restart). A request still carrying the old `Mcp-Session-Id` fell through to
  `400 Bad request: missing or invalid session`. The MCP spec (Session
  Management) requires `404` for a session the server no longer knows, and 404 is
  the only response that tells a client to re-initialize, so clients kept
  retrying the dead session until someone reconnected by hand. POST, GET and
  DELETE now answer `404` with JSON-RPC `-32001 Session not found`, matching the
  MCP SDK. A request with no session id that isn't `initialize` still gets `400`.

### Added
- Session lifecycle logging: init (with user and write access), close, idle
  expiry and not-found, each with the live session count. Only an 8-character
  session-id prefix is logged, since a session id is bearer-equivalent.

## [2.5.0] - 2026-08-26

### Changed
- **The container image now binds every interface by default**
  (`MEDIAWIKI_MCP_HOST=0.0.0.0`, set in the Dockerfile). Previously the image
  fell back to the code default of `localhost`, which alpine resolves to `::1`
  first, so an unconfigured container listened on IPv6 loopback only — the
  published port reached nothing and the built-in `HEALTHCHECK` could never
  pass, leaving the container permanently `unhealthy`. Deployments that already
  set `MEDIAWIKI_MCP_HOST` are unaffected, and an explicit value still wins.
  The stdio/CLI path is unchanged and still defaults to `localhost`.
- Image base moved from `node:20-alpine` to `node:22-alpine`; Node 20 reached
  end of life in April 2026.

### Fixed
- **Bot-password session expiry made writes silently fail as anonymous** (#12).
  `ActionClient.login()` ran once at startup and was never called again, so after
  the wiki's session expiry (`$wgObjectCacheSessionExpiry`, default 1h) every
  write went out unauthenticated while reads kept working. Writes now send
  `assert=user` so an expired session fails with `assertuserfailed` instead of an
  anonymous edit or a misleading group-rights error, and on an auth error the
  client re-logs-in, refreshes the CSRF token, and retries the request once.
- **`list-wikis` reported configuration, not session state.** It now verifies the
  live session per wiki via `action=query&meta=userinfo` (re-establishing an
  expired session when possible) and reports `authenticated as <user>`,
  `anonymous`, or `auth error: <detail>`.
- **Startup login failure silently downgraded a wiki to an anonymous client.**
  The credentialed clients now stay registered, so reads keep working and the
  next write re-attempts login instead of staying anonymous for the life of the
  process.

### Added
- Regression tests pinning exact-name cookie replacement, so the separate
  `<prefix>_session` and `<prefix>_BPsession` cookies are both retained.

## [2.4.0] - 2026-08-12

### Added
- **Idle-session TTL and hard session cap.** `SessionRegistry` sweeps sessions
  that have gone idle and rejects new `initialize` requests once the cap is
  reached. Configurable via `MEDIAWIKI_SESSION_IDLE_TTL_MS` (default 30 minutes)
  and `MEDIAWIKI_MAX_SESSIONS` (default 1000); both documented in `.env.example`.
- First `CONTRIBUTING.md` — local throwaway-wiki setup, bot-password creation,
  test and release flow, and the known rough edges hit while writing it.

### Fixed
- **Session leak in the HTTP transport.** The session map had no idle TTL and no
  size cap, and cleanup only ran from `transport.onclose` — which never fires for
  a session abandoned rather than closed (client crash, dropped connection, proxy
  timeout). Each leaked entry pinned an `McpServer` and a `WikiOrchestrator`
  holding a live client per registered wiki. `POST`/`GET`/`DELETE` now all route
  through the same expiry-checked lookup; previously only `POST` consulted any
  guard.
- **`MEDIAWIKI_MCP_PORT` crash on non-numeric input.** `parseInt` returned `NaN`,
  which reached `net.Server.listen()` and aborted startup with an uncaught
  `RangeError`. Invalid or out-of-range values now fall back to the default port.
- Session TTL and cap env vars are parsed through a positive-integer guard, so a
  malformed value falls back to its default instead of propagating `NaN` and
  silently disabling both the sweep and the cap.

### Changed
- `npm publish`, the GHCR image, and the GitHub Release now run behind the
  `release` environment and wait on maintainer approval; merging a version bump
  still auto-tags.

## [2.3.0] - 2026-06-29

### Added
- **Claude Desktop bundle (`.mcpb`).** Releases now build and attach a
  `mediawiki-mcp-<version>.mcpb` one-click bundle, matching the gitlab-mcp and
  bookstack-mcp servers. `npm run build:mcpb` produces it locally.
- `mcpb/manifest.template.json` with `user_config` for the single-wiki setup
  (Base URL + bot username/password) plus optional advanced multi-wiki fields
  (`MEDIAWIKI_WIKIS`, `MEDIAWIKI_DEFAULT_WIKI`).

### Fixed
- Report the real package version at runtime (the unreleased 2.2.1 fix ships here).

## [2.2.0] - 2026-06-28

### Added
- Connector prompts for the Claude.ai connector menu.

### Fixed
- Token-store fixes for OAuth broker session state.

## [2.1.0] - 2026-06-28

### Added
- Microsoft Entra–authenticated Claude.ai connector (OAuth gate with bot-account
  backend).
- Documented `claude mcp add` install with environment-variable samples.

## [2.0.1] - 2026-04-13

### Added
- Claude Code plugin manifest and release CI.

## [2.0.0]

### Added
- Initial public release: multi-wiki MediaWiki MCP server over the REST and Action
  APIs, with bot-password auth, stdio and streamable-HTTP transports, search,
  categories, page history, files, and link tools.

[Unreleased]: https://github.com/ttpears/mediawiki-mcp/compare/v2.7.1...HEAD
[2.7.1]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.7.1
[2.5.1]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.5.1
[2.5.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.5.0
[2.4.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.4.0
[2.3.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.3.0
[2.2.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.2.0
[2.1.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.1.0
[2.0.1]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.0.1
[2.0.0]: https://github.com/ttpears/mediawiki-mcp/releases/tag/v2.0.0

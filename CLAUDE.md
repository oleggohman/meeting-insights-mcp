# CLAUDE.md

Conventions for agents working on this repository. See `README.md` for what the server does and how to install it.

## What this is

A read-only MCP server for the AudioCodes Meeting Insights Integration API v1, shipped as a Claude Code plugin (local stdio mode) and as a Docker image for running behind LiteLLM (gateway mode, Streamable HTTP, per-user access). The source of truth for paths, parameters, enums and response shapes is `docs/api/meeting-insights-openapi.json`, except for the known deviations below.

## Layers

Dependencies point one way only:

```
config → auth → api → gateway → tools / resources / prompts → server → index
```

- `src/config.ts`: reads and validates the `MeetingInsights_*` env vars, the only config source. Pure: takes `env` as its argument.
- As a plugin, `.mcp.json` fills the credential and host vars from the `userConfig` in `.claude-plugin/plugin.json` (`${user_config.*}`); `test/packaging.test.ts` keeps the two in sync.
- As a Claude Desktop extension, `mcpb/manifest.json` carries the same `user_config` (Desktop Chat and Cowork drop plugin servers that use `${user_config.*}`). `npm run pack:mcpb` (`scripts/pack-mcpb.mjs`) packs it with the committed `dist/index.js` (as `server/index.mjs`: the archive has no `package.json`, so the `.mjs` extension keeps it ESM) into a reproducible `meeting-insights-<version>.mcpb` (git-ignored); build it from the tagged commit and attach it to the GitHub release.
- `src/auth/token-manager.ts`: client-credentials token, cache, refresh, single-flight.
- `src/api/`: HTTP core (`http.ts`: auth, 401 retry, 429 backoff, `redirect: "error"`, timeouts), errors, query building, paging, one typed method per operation.
- `src/gateway/`: gateway mode only. `auth.ts` verifies the LiteLLM-signed caller JWT (RS256 against the JWKS, `iss`, `aud`, `exp`, a well-formed `email`; a token that passes every check but has no `email` is reported as `signedWithoutEmail`) and the `X-MeetingInsights-Gateway-Secret` header; `scoped-api.ts` (`createScopedApi`) is the per-user access policy, a `MeetingInsightsApi` decorator for one caller email; `access-cache.ts` caches its allow/deny decisions (60 s, per caller); `http.ts` is the stateless Streamable HTTP server (`POST /mcp`, `GET /healthz`) that builds one `McpServer` per request: bound to that request's caller (`buildRequestDeps`), or, for a request without a token or without an `email` claim, a discovery-only server that cannot call the API (`buildDiscoveryDeps`).
- `src/tools/`, `src/resources.ts`, `src/prompts.ts`: the MCP surface. They talk to the API only through the injected client.
- `src/server.ts`: `createServer(deps)`. All I/O comes in through `deps`, so it is testable.
- `src/startup.ts`: pure startup decisions for the entry point (`planStartup`: stdio, gateway or exit; the secrets the logger masks).
- `src/index.ts`: the only place that wires the real `process.env`, `fetch`, logger and the stdio or HTTP transport.

Keep logic out of `index.ts`. New behaviour goes in the lowest layer that owns it.

## Gateway mode rules

Gateway mode is a security boundary: each caller sees only the recordings they own (`meetingOwner.email`) or attended (`participants[].email`), matched on the LiteLLM user email in canonical form. Local mode is unchanged and must stay so.

- **Every gateway-mode data path goes through `createScopedApi`.** Tools, resources, prompts and `check_connection` get only the caller's scoped API; `createServer` refuses an unscoped API in gateway mode. Never hand the org-wide client to anything that serves a gateway request, and never add a bypass.
- **Admin callers are the only exception.** A caller whose verified email exactly matches (canonical form) `MeetingInsights_GATEWAY_ADMIN_EMAILS` gets the org-wide API with `access: {mode: "gateway-admin", caller}` (the full local tool and prompt set). This is the only unscoped gateway path and is decided in `buildRequestDeps` (`src/gateway/http.ts`) only; `createServer` accepts it only for a caller in the configured list. Discovery requests (no token, or no `email` claim) are never admin. Never commit a real admin email.
- **One email rule.** Every identity comparison (the `email` claim, the admin list, `upn` arguments, recording owners and participants) goes through `canonicalEmail` (`src/config.ts`): surrounding ASCII spaces removed, only A-Z lower-cased, and anything else that could make two different strings equal is refused, not repaired (other whitespace, control, format or other invisible (default-ignorable) characters, text that is not NFKC-normalized, more than 320 characters). Never compare emails with `trim()` or `toLowerCase()`: both are Unicode-aware and fold look-alikes (the Kelvin sign, U+FEFF) onto another address.
- **One NOT_FOUND.** Every denial and every 404 on a by-id path throws the fixed `NOT_FOUND` from `scoped-api.ts` (no request id, no timestamp), so "exists but not yours" and "does not exist" look the same. Refusals of a foreign `upn` or a log method use `NOT_PERMITTED` (status 0, no scopes line), never a 403.
- **New tools and resources** need gateway-mode security tests (another user's id gives the same error as a missing one; lists never contain a foreign recording; see `test/gateway/acceptance.test.ts`). Org-wide data (the log tools, `audit_review`) is not registered in gateway mode.
- No fallback to full access when the identity is missing, invalid or expired. A wrong or missing gateway secret, or a present token that fails verification (bad signature, expired, wrong `iss`/`aud`/`alg`, malformed `email`), gets 401, also for discovery. The caller comes only from the token's `email` claim, never from a client-supplied header or argument.
- **Discovery is the only thing served without an identity.** A request with the secret but no `Authorization` header, or with a valid token that has no `email` claim (LiteLLM's health check, session handshake, dashboard and keys without a user email), may carry only the methods in `DISCOVERY_METHODS` (`initialize`, `notifications/initialized`, `ping`, `tools/list`); any other method gets 401 before any tool runs. It is served by `buildDiscoveryDeps`: an API that refuses every call (`createDeniedApi`), no token source, a placeholder caller, never admin. Never add a method that returns caller or tenant data to `DISCOVERY_METHODS`, and keep everything it serves the same for every caller (tool names and descriptions must not contain the caller).

## Development rules

- **TDD.** Write the failing test first, then the implementation. Every change carries tests for the success and the error paths.
- **One test run at a time.** Never run two test processes in parallel. `test/index.test.ts` and `test/packaging.test.ts` spawn child processes and take a few seconds; that is expected.
- **`fetch` is always injected and mocked.** No test calls the real Meeting Insights API.
- **Fixtures** (`test/fixtures/`) come only from the spec examples or are hand-written with placeholders (`example.com` hosts, `user@example.com` UPNs, made-up ids). Never paste live responses, tenant data or real UPNs.
- Node: development needs 22.12 or later (vitest); the bundle targets Node 20 (`engines`, esbuild `target`), so do not use newer runtime APIs in `src/`.
- Before claiming a change is done, run:

  ```sh
  npm run lint && npm run typecheck && npm run build && npm run check:dist && npm test
  npx prettier --check src test scripts README.md CLAUDE.md
  ```

## The committed bundle

The plugin runs `dist/index.js`, which is committed and must be byte-identical to the esbuild output. **Before every commit that touches `src/`**, run:

```sh
npm run build && npm run check:dist
```

and commit the rebuilt `dist/index.js` in the same commit. `check:dist` rebuilds into a temp dir and fails on any difference. Do not hand-edit `dist/` and do not run Prettier on it (it is in `.prettierignore`).

## Versions stay in sync

These must always carry the same version:

- `package.json` `version`
- `.claude-plugin/plugin.json` `version`
- `skills/meeting-insights/SKILL.md` frontmatter `version`
- `mcpb/manifest.json` `version` (the Claude Desktop extension)

The server reads its version from `package.json` at build time, so rebuild `dist/` after a bump. `test/packaging.test.ts` checks all four.

## Runtime rules

- **stdout is reserved for the MCP protocol.** Never `console.log`. Use the logger, which writes to stderr.
- **Redact secrets.** The client secret and tokens never appear in logs, tool results or error messages. Config errors name variables, never their values. `check_connection` reports token expiry, never the token.
- Hosts are HTTPS FQDNs only, and `fetch` uses `redirect: "error"`, so credentials never reach another host.
- Every tool is read-only (`readOnlyHint: true`). Do not add write operations.
- API failures become tool errors (`isError: true`) with code, HTTP status, description, `request_id` and, for a 403, the scopes the tool needs.

## Known deviations from the published spec

Verified with read-only live probes; the code follows the live API:

- `GET /auditLogs`: 1-based `page` (`page=0` → 400), page size param `pageSize` (the spec's `limit` is ignored), top-level response `{data, page, pageSize, nextPage, previousPage, pagesCount, totalCount}`. `extractAuditLogs` still accepts the spec shape `{pageRecord, userActivityLogs}` as a fallback.
- `GET /apiActivityLogs`: needs `from` in practice (400 without it). `get_api_activity_logs` defaults it to `to` (or now) minus 7 days.
- Recordings lists match the spec (0-based `page`, `limit`, `{pageRecord, recordings}`), except that `limit` is capped at 50: `limit=51` or more → 400 `INVALID_REQUEST`, while the spec states no maximum. The four list tools allow `limit` 1..50 and `allPages` pages by 50.
- `GET /recordings/{id}/insights` returns the insight text inline (`contents` on `systemSummaries[]` and, per the spec, on the nested `systemMeetingPrep[].systemMeetingPrep[]` entries; `content` on action items, decisions, Q&A, issues and solutions and templates; `systemOutlines[].topics[]` have no content field). Only some entry types carry a `recapStatus` (summaries, Q&A, issues and solutions, meeting prep); action items, decisions and templates do not. Tool descriptions, prompts and the skill must say the same.

If a new deviation is found, record it here, in `README.md` and in the tool description, and keep the spec shape as a fallback where it is cheap.

## Live smoke test

`MI_LIVE=1 npm run smoke` (`scripts/smoke.ts`) calls the real API through the MCP tool layer.

- Run it only when the user asks. It needs their credentials in the environment.
- It must stay read-only, use small windows and page sizes, and print only step status and response shapes. Never print tokens, ids, names, UPNs, subjects, transcript or insight text.
- Without `MI_LIVE=1` it must make no network call (`test/smoke-gate.test.ts`).
- Inside the Claude sandbox the `tsx` CLI can fail with an IPC `EPERM`; `node --import tsx scripts/smoke.ts` works.

## Public repository hygiene

The GitHub repository is public.

- Never commit secrets, tokens, `.env` files, real UPNs, client ids, tenant hosts or meeting data. Use `example.com` placeholders in tests and docs.
- Never stage `.claude/` or `.boost/` (local tooling, git-ignored).
- Conventional Commits, one logical change per commit. Code comments in English.

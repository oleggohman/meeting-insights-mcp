# Gateway mode: per-user access behind LiteLLM

## Overview
- Add a **gateway mode** to the Meeting Insights MCP server: Streamable HTTP behind LiteLLM, where each caller (identified by the LiteLLM user **email** in a LiteLLM-signed JWT) sees only their own meetings. The server keeps using the same org API keys as today.
- **Local (stdio) mode stays unchanged**: whoever has the API keys sees all meetings and all tools.
- Approved design: `docs/superpowers/specs/2026-11-29-gateway-per-user-design.md` (read it first; it is the source of truth for rules, settings and non-goals).

## Context (from discovery)
- Entry and wiring: `src/index.ts` (stdio transport, config, logger, token manager, API client), `src/server.ts` (`createServer(deps)` registers tools, resources, prompts through the shared `run` wrapper; every API call goes through `ctx.api`/`deps.api`; no module-level mutable state).
- API client: `src/api/recordings.ts`, `src/api/logs.ts`, combined as `MeetingInsightsApi`; errors in `src/api/errors.ts` (`parseErrorResponse` keeps the server's description/request_id/timestamp; `toToolError` prints `request_id` and, on 403, "Required scopes").
- Tools `src/tools/*`, resources `src/resources.ts` (`toMcpError`, -32002 for 404), prompts `src/prompts.ts`, config `src/config.ts`.
- Packaging: esbuild bundle `dist/index.js` checked by `check:dist`; `THIRD_PARTY_NOTICES` test lists every bundled package.
- MCP SDK 1.32.x: `StreamableHTTPServerTransport` (Node wrapper around the web-standard transport, imports `@hono/node-server`); `jose` 6.x is already an SDK dependency.
- Verified live (design doc): per-user endpoints return owned and attended recordings; `participants[].email`/`meetingOwner.email` populated; recordings `limit` max 50 (fixed in 0.2.3).
- LiteLLM 1.113 `mcp_jwt_signer` guardrail: `Authorization: Bearer` RS256 JWT (`iss`, `aud`, `sub`, `email`, `scope`, `exp`), keys at `http://litellm:4000/.well-known/jwks.json`.

## Development Approach
- **testing approach**: TDD (tests first, see them fail, then implement)
- complete each task fully before moving to the next; small, focused changes
- **CRITICAL: every task MUST include new/updated tests** for code changes in that task (success and error cases)
- **CRITICAL: all tests must pass before starting next task** — no exceptions
- **CRITICAL: update this plan file when scope changes during implementation**
- run `npm run lint && npm run typecheck && npm test` after each change; tests one run at a time
- local stdio behaviour must not change (existing tests stay green)
- this branch is rebased onto `main` once 0.2.3 (recordings limit fix) is merged, before Task 8
- public repo: no real emails, tenant names, ids or counts in code, tests, fixtures, plan or docs

## Testing Strategy
- **unit tests** (vitest): config; JWT verification with locally generated RSA keys and a JWKS served by an in-process 127.0.0.1 HTTP server; scoped API policy with a fake underlying API; server registration per mode; HTTP gateway via an in-process server on an ephemeral port with real `fetch` (headers `Accept: application/json, text/event-stream`, `Content-Type: application/json`).
- **security tests are first-class**: every design anti-goal has a test — another user's recording / insight / template / transcript → the same "not found" as a missing one (identical rendered text, no `request_id`, same MCP error code for resources); missing/invalid/expired/no-`exp`/wrong-`aud`/wrong-`iss`/`alg: none`/HS256/unknown-`kid` token → 401; missing/wrong/duplicated gateway secret → 401; log tools absent and refused; invalid gateway config never falls back to stdio; list results never contain a recording the caller neither owns nor attends.
- **e2e**: against the user's local LiteLLM with the user's test account (Post-Completion, done together with the user because it changes LiteLLM config).
- no calls to the Meeting Insights API from tests; fixtures use `example.com` placeholders.

## Progress Tracking
- mark completed items with `[x]` immediately when done
- add newly discovered tasks with ➕ prefix
- document issues/blockers with ⚠️ prefix
- keep plan in sync with actual work done

## Solution Overview
- **Mode** from `MeetingInsights_MODE` (`local` default, `gateway`).
- **Access as a decorator over the API client**: `createScopedApi(api, caller, {cache})` implements `MeetingInsightsApi` and enforces every per-user rule. In gateway mode, tools, resources and `check_connection` only ever receive the scoped API (createServer refuses an unscoped one), so the rules live in one tested module and cannot be bypassed.
- **Gateway HTTP**: Node `http` server; `GET /healthz` → `ok`; `POST /mcp` → gateway secret → JWT → read body (≤ 1 MB) → fresh `McpServer` bound to the caller's scoped API → stateless `StreamableHTTPServerTransport` (`enableJsonResponse: true`) → `handleRequest(req, res, parsedBody)` → close on `res` close. One server per request isolates callers; the access cache is shared across requests and keyed per caller.
- **Registration per mode**: gateway mode does not register the three log tools or the `audit_review` prompt.
- **Docker** image for gateway mode; plugin and npx stay local mode.

## Technical Details
- **New settings (gateway mode only)**:
  | Variable | Rule |
  |---|---|
  | `MeetingInsights_MODE` | `local` (default) or `gateway`; anything else is a config error |
  | `MeetingInsights_HTTP_HOST` | default `0.0.0.0` |
  | `MeetingInsights_HTTP_PORT` | default `8080`, integer 1..65535 |
  | `MeetingInsights_AUTH_JWKS_URL` | required; `http(s)` URL (http allowed on the private Docker network) |
  | `MeetingInsights_AUTH_ISSUER` | required |
  | `MeetingInsights_AUTH_AUDIENCE` | required |
  | `MeetingInsights_GATEWAY_SECRET` | required; ≥ 32 characters; non-enumerable and redacted from logs like the client secret |
- **Startup rule**: the config failure branch carries the parsed `mode` when it can be parsed. `index.ts` keeps today's "serve stdio with a config error" behaviour **only** when the raw mode is unset or `local`; any config error with mode `gateway`, or an unparseable mode, exits non-zero naming the problems. Gateway mode never starts half-configured and never answers stdio.
- **JWT verification** (`src/gateway/auth.ts`): `jose` (pinned to the version range the SDK already uses, so one copy is bundled) `createRemoteJWKSet` (cache, refetch on unknown `kid` with cooldown) + `jwtVerify` with `algorithms: ["RS256"]`, `issuer`, `audience`, `clockTolerance: 60`, `requiredClaims: ["exp"]`; require a non-empty string `email`; caller = `email.trim().toLowerCase()`. Any failure → `AuthError` (generic to the client).
- **Gateway secret**: header `X-MeetingInsights-Gateway-Secret`; compare SHA-256 digests of expected and provided with `crypto.timingSafeEqual` (no length branch); reject a missing, empty, array-valued or duplicated header.
- **Scoped API policy** (`src/gateway/scoped-api.ts`, caller = email):
  - **One fixed not-found error**: `NOT_FOUND = new MeetingInsightsError({code: "RESOURCE_NOT_FOUND", status: 404, description: "not found"})` — no `requestId`, no `timestamp`. Used for every denial **and** every 404 from the access lookup and from by-id calls, so "exists but not yours" and "does not exist" render identically in tools and resources.
  - **Refusals** (foreign `upn`, log methods): a local code (e.g. `NOT_PERMITTED`, status 0) with the text "not permitted in gateway mode" — not 403, so no misleading "Required scopes" line.
  - `listRecordings(f)` → `listUserRecordings(caller, f)`; `listRecordingsWithInsights(f)` → `listUserRecordingsWithInsights(caller, f)`. `listUser*(upn, f)` only when `upn` equals the caller (case-insensitive), else refusal without calling the API.
  - **List post-filter** (defence in depth, no extra calls): drop any returned recording whose `meetingOwner.email` and `participants[].email` don't include the caller (a row with neither field is dropped — the safe choice; list rows carry `participants`, verified live); count dropped rows and log at warn (without emails or ids). `pageRecord.totalCount`/`pagesCount` may then exceed the rows returned — acceptable, comment it in the code.
  - **By-id access** (`getRecording`, `getRecordingWithInsights`, `getInsightContent`, `getTemplateContent`, `getTranscript`, `probeTranscript`): `assertAccess(id)` via `getRecording(id)` → allowed iff owner or participant (case-insensitive). `getRecording` returns the lookup result instead of fetching twice.
  - **Insight/template binding**: `getInsightContent(id, insightId)` and `getTemplateContent(id, templateId)` additionally require the id to be present in `getRecordingWithInsights(id)` (any `system*[].id` for insights, including the nested `systemMeetingPrep[].systemMeetingPrep[].id`; `systemTemplates[].id` for templates); otherwise `NOT_FOUND`. This holds regardless of how the API resolves those ids.
  - **Log methods**: always refused (defence in depth; the tools are not registered).
  - **Access cache**: created once per gateway process (`createAccessCache({ttlMs: 60_000, maxEntries: 500, now})`) and passed into each `createScopedApi`; keyed `Map<caller, Map<recordingId, entry>>`; caches allow/deny and the insight/template id sets.
- **check_connection in gateway mode**: `ToolContext` gains `access`; the report adds `mode: "gateway"` and `caller`; the vtt probe uses the scoped API (the caller's first recording); the monitor probe reports `UNTESTED (not available in gateway mode)`. The host names stay visible (documented).
- **HTTP handling**: route before building anything — `GET /healthz` → 200 `ok`; `GET`/`DELETE /mcp` → 405; other paths → 404; `POST /mcp`: secret, then token (401 + `WWW-Authenticate: Bearer` + generic JSON-RPC error body), then read the body up to 1 MB (413 above; invalid JSON → 400 with JSON-RPC -32700), then a new `StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true})` and `McpServer`, `await server.connect(transport)`, `await transport.handleRequest(req, res, parsedBody)`, and close both on `res` `close`. Never log tokens, the secret or emails at info level.
- **Docker** (built and run on labdock per CLAUDE.md: `docker --context labdock`): `Dockerfile` (`node:22-alpine`, copy `dist/index.js` and `package.json`, `USER node`, `ENV MeetingInsights_MODE=gateway`, `EXPOSE 8080`, `HEALTHCHECK` with node `fetch` to `/healthz`, no curl/wget), `.dockerignore`, `examples/gateway/docker-compose.yml` (external `litellm-net` network, no published host port), `examples/gateway/litellm-config.yaml` (guardrail + `meeting_insights` http + `static_headers` secret from `os.environ`).

## What Goes Where
- **Implementation Steps** (`[ ]`): code, tests, Docker files, docs in this repo.
- **Post-Completion**: real LiteLLM e2e with the user, release, marketplace.

## Implementation Steps

### Task 1: Gateway settings and startup rule in config

**Files:**
- Modify: `src/config.ts`
- Modify: `test/config.test.ts`

- [x] write tests first: default mode `local` with no gateway fields; `gateway` requires JWKS URL, issuer, audience, secret (each missing one named); secret < 32 chars rejected; port default 8080 and invalid values rejected; host default `0.0.0.0`; unknown mode rejected; empty strings = unset; secret never in `JSON.stringify`/`String()`; the failure branch carries `mode` when parseable (`gateway`), and marks an unparseable mode
- [x] implement the settings in `loadConfig` (gateway block only in gateway mode; secret non-enumerable)
- [x] run tests — must pass before task 2

### Task 2: JWT caller verification and gateway secret

**Files:**
- Modify: `package.json`, `package-lock.json` (pin `jose` in the SDK's range)
- Create: `src/gateway/auth.ts`
- Create: `test/gateway/auth.test.ts`

- [x] confirm only one `jose` copy ends up in node_modules/bundle
- [x] write tests first (local RS256 key pair, JWKS from an in-process 127.0.0.1 server): valid → lower-cased email; wrong signature, wrong `iss`, wrong `aud`, expired, no `exp`, `nbf` beyond 60 s, `alg: none`, HS256 with the public key as secret, unknown `kid`, no `kid` with multiple keys, missing/empty/non-string `email`, malformed token, missing `Bearer` prefix, unreachable JWKS → `AuthError`
- [x] write tests for the secret check: match; mismatch; different length; missing; empty; array-valued/duplicated header
- [x] implement `createCallerVerifier({jwksUrl, issuer, audience})` → `(authorizationHeader) => Promise<string>` and `checkGatewaySecret(expected, providedHeaderValue)`
- [x] run tests — must pass before task 3

### Task 3: Scoped API and access cache

**Files:**
- Create: `src/gateway/scoped-api.ts`, `src/gateway/access-cache.ts`
- Create: `test/gateway/scoped-api.test.ts`, `test/gateway/access-cache.test.ts`

- [x] write tests first with a fake underlying API recording every call:
  - lists rewrite to the user endpoints with the caller email and the other filters preserved; foreign rows in a list response are dropped (and counted)
  - `upn` = caller (any case) allowed; other `upn` refused with the "not permitted in gateway mode" text and no "Required scopes" line, without calling the API
  - owner allowed; participant allowed; neither → `NOT_FOUND`; missing `meetingOwner`/`participants` → `NOT_FOUND`
  - a real 404 whose fake body carries a `request_id` renders to **exactly** the same `toToolError` text as a denial
  - the underlying by-id call is never made when denied (transcript, insight content, template content, probe)
  - `getRecording` makes one underlying call (returns the lookup result)
  - insight id from another recording (not in this recording's `system*[].id`) → `NOT_FOUND`; a nested meeting-prep id is accepted; template id must be a `systemTemplates[].id` (not the `templateId` field)
  - log methods always refused
- [x] write access-cache tests: hit within TTL; expiry after 60 s (fake clock); size bound evicts oldest; one caller's entry never serves another caller
- [x] implement `createAccessCache(...)` and `createScopedApi(api, caller, {cache})` (brand the returned object so `createServer` can tell it is scoped)
- [x] run tests — must pass before task 4

### Task 4: Mode-aware server registration and check_connection

**Files:**
- Modify: `src/server.ts`, `src/tools/connection.ts`, `src/prompts.ts`, `src/resources.ts`
- Modify: `test/server.test.ts`, `test/tools/connection.test.ts`, `test/prompts.test.ts`, `test/resources.test.ts`

- [x] write tests first: gateway `createServer` lists 10 tools (no log tools) and no `audit_review` prompt; it throws when given an unscoped API; local mode unchanged (13 tools, 4 prompts); `check_connection` in gateway mode reports `mode`, `caller`, monitor `UNTESTED`; resources in gateway mode: list callback only shows the caller's recordings, and a denied read returns the same MCP error (code -32002 and message) as a real 404
- [x] implement: `ServerDeps.access` (`{mode: "local"}` default | `{mode: "gateway", caller}`), `ToolContext.access`, mode-dependent registration, the scoped-API guard
- [x] run tests — must pass before task 5

### Task 5: Gateway HTTP server

**Files:**
- Create: `src/gateway/http.ts`
- Create: `test/gateway/http.test.ts`

- [x] write tests first (in-process server on an ephemeral 127.0.0.1 port, real `fetch`, local JWKS from Task 2, fake underlying API):
  - `GET /healthz` → 200 `ok` without auth; `GET`/`DELETE /mcp` → 405; unknown path → 404
  - `POST /mcp` without/with wrong/duplicated secret, without token, with invalid token → 401 + `WWW-Authenticate: Bearer`, and no tool executed
  - valid secret + token: `initialize`, `tools/list`; `tools/call` in a fresh request **without** `initialize` succeeds
  - `tools/call list_recordings` hits the user endpoint with the caller's email
  - concurrency: two callers' requests overlap for real (the fake API holds responses with deferred promises released in reverse order) and each sees only their own data
  - cache shared across requests: two POSTs by the same caller for the same id → one access lookup; a different caller does not reuse it
  - body over 1 MB → 413; invalid JSON → 400 / -32700
  - no token, secret or email in info-level logs
- [x] implement `startGatewayServer({config, deps, verifier, logger})` per Technical Details (shared access cache, per-request scoped API + server + transport, `handleRequest(req, res, parsedBody)`, close on `res` close)
- [x] run tests — must pass before task 6

### Task 6: Entry point mode switch

**Files:**
- Modify: `src/index.ts`
- Modify: `test/index.test.ts`

- [x] write tests first: spawned server with mode `gateway` and a local JWKS answers `/healthz`; gateway mode with missing gateway settings, or with the API credentials missing, exits non-zero naming them and answers no stdio `initialize`; unknown mode exits non-zero; unset/`local` mode still serves stdio exactly as before (including the config-error behaviour); SIGTERM/SIGINT close the HTTP server and exit 0; the gateway secret is in the logger redaction set
- [x] implement the switch (stdio path untouched)
- [x] run tests — must pass before task 7

### Task 7: Docker image and gateway examples

**Files:**
- Create: `Dockerfile`, `.dockerignore`
- Create: `examples/gateway/docker-compose.yml`, `examples/gateway/litellm-config.yaml`
- Create: `examples/gateway/.env.example` (placeholders only; `.gitignore` gains `!.env.example`)
- Modify: `test/packaging.test.ts`, `.gitignore`

- [x] write tests first (static): non-root, `MeetingInsights_MODE=gateway`, only `dist/index.js` and `package.json` (+ `LICENSE`, `THIRD_PARTY_NOTICES`) copied, exact `node:22.x.y-alpineX.Y` tag, `HEALTHCHECK` with node `fetch` (no curl/wget), no secrets baked in, `.dockerignore` excludes `.env*`; compose uses the external `litellm-net` network and publishes no host port; the LiteLLM example has the `mcp_jwt_signer` guardrail (`pre_mcp_call`), the `meeting_insights` http entry and the `X-MeetingInsights-Gateway-Secret` static header from `os.environ`; only placeholder values
- [x] write the files
- [x] `docker --context labdock build`, run with placeholder settings and a placeholder JWKS URL, confirm `/healthz` answers, then remove the container and image on labdock (also checked: uid 1000 `node`, HEALTHCHECK healthy, POST /mcp without secret → 401, SIGTERM exit 0)
- [x] run tests — must pass before task 8

### Task 8: Version 0.3.0, notices and bundle

**Files:**
- Modify: `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `skills/meeting-insights/SKILL.md` (version), `THIRD_PARTY_NOTICES`, `dist/index.js`

- [x] rebase onto `main` with 0.2.3 merged; resolve conflicts; full suite green
- [x] bump to 0.3.0 (root version fields only)
- [x] regenerate `THIRD_PARTY_NOTICES` for every newly bundled package (expected: `jose`, `@hono/node-server`, and `hono` if esbuild keeps it) so the packaging test passes (already complete from task 6; re-checked against the bundle after the rebase, no change needed)
- [x] `npm run build && npm run check:dist`
- [x] run tests — must pass before task 9

### Task 9: Verify acceptance criteria
- [x] every design anti-goal has a passing test (list test names in the progress log); added `test/gateway/acceptance.test.ts` (tool layer over the real HTTP client, fetch mocked); LiteLLM checks (done in post-completion e2e)
- [x] local stdio mode: full suite green, plugin `.mcp.json` unchanged, `npx` path still answers `initialize`
- [x] run in order and show output: `npm run lint && npm run typecheck && npm run build && npm run check:dist && npm test && npm run coverage` (≥ 85% lines on `src/`)
- [x] secret/PII scan: `trivy fs --scanners secret,misconfig .` and grep `src test examples docs` for real emails, tenant hosts other than the documented SaaS defaults, ids

### Task 10: [Final] Update documentation
- [x] README "Gateway mode (LiteLLM)": how it works, settings table, Docker/compose, LiteLLM config (guardrail + server + secret), access-rules table, limitations (email must equal the Meeting Insights UPN; shared-only recordings hidden; no log tools; `check_connection` shows the host names), security notes (each user needs their own LiteLLM identity, never the master key)
- [x] CLAUDE.md: gateway layer; "all gateway access goes through createScopedApi"; security tests required for any new tool or resource
- [x] SKILL.md: in gateway mode only the caller's meetings and no log tools are available
- [x] move this plan to `docs/plans/completed/` (done by orchestrator)

## Post-Completion
*Done together with the user; concrete emails, ids and counts are kept out of the repo*

**E2E against the local LiteLLM** (the user's test account):
- run the gateway container on `litellm-net` with the API keys and the `AUTH_*`/secret settings
- add the guardrail and switch `meeting_insights` to http + `static_headers` in `litellm_proxy/config.yaml`; recreate LiteLLM
- first check (stop if it fails): the signed token reaching the MCP carries `email` equal to the test account's email
- with that account's LiteLLM key: `list_recordings` returns only that account's meetings, including the meeting it only attended, with a post-filter drop count of 0 (compare with the org-key baseline taken locally); `get_recording` on another user's recording → not found; log tools absent
- probes (read-only): the user endpoint with `ownersUpns=<another user>` adds nothing foreign (post-filter is the safety net either way); own recording id with another recording's insight id → not found
- replay check: a valid token without the gateway secret → 401

**Release**: merge to `main`, Trivy, tag `v0.3.0`, GitHub release, marketplace bump.

# Meeting Insights MCP Server

## Overview
- Build a TypeScript MCP server (stdio) that exposes the full AudioCodes Meeting Insights Integration REST API (v1) to Claude: recordings, insights, recap templates, transcripts, and monitoring logs.
- Problem: today the data is only reachable through the Meeting Insights UI or hand-written REST calls with a 15-minute bearer token. The MCP lets an agent list meetings, read insights/transcripts and audit logs directly.
- Covers every operation in the spec (`docs/api/meeting-insights-openapi.json`, 13 operations), plus MCP resources and prompts. Packaged as a Claude Code plugin for the `oleggohman/cc-things` marketplace.
- The GitHub repo `oleggohman/meeting-insights-mcp` is **public**: no secrets, tokens, tenant data or real UPNs may ever be committed.

## Context (from discovery)
- Repo: fresh `git init`, no commits, `origin` = `https://github.com/oleggohman/meeting-insights-mcp.git` (public, empty). Untracked local tooling dirs `.boost/` and `.claude/` exist and must never be committed. Files so far: `docs/api/meeting-insights-openapi.json` (OpenAPI 3.0.3, extracted from the official public reference page) and this plan.
- API facts (verified live on 2026-11-28):
  - API host: `https://emea.meetinginsights.com/api/integration/v1/...` (env `MeetingInsights_HOST`).
  - Token: `POST https://iam.audiocodesaas.com/auth/api/v2/token`, `application/x-www-form-urlencoded`, `client_id`, `client_secret`, `grant_type=client_credentials` (env `MeetingInsights_IAM_HOST`). Returns `access_token`, `expires_in: 900`, `token_type: Bearer` plus `refresh_token`, `id_token`, etc. (never exposed).
  - `GET /recordings?limit=1` → 200 `{pageRecord, recordings}`.
  - `GET /apiActivityLogs?pageSize=1` (no `from`) → 400. The spec marks `from` optional, but live behaviour suggests it is required → the tool defaults `from` (see Technical Details).
  - The web app's `iamUrl` is WAF-blocked for script clients: do not use.
- Credentials: `MeetingInsights_CLIENT_ID` / `MeetingInsights_CLIENT_SECRET` environment variables. Never logged, never committed.
- Operations (operationId → path → scopes, verified in the spec):
  | operationId | path | scopes |
  |---|---|---|
  | getAccessToken | `POST /auth/api/v2/token` (IAM host) | – (internal only, not a tool) |
  | getApiActivityLogs | `/apiActivityLogs` | `extapi/monitor/r` |
  | getAuditLogs | `/auditLogs` (`from` required) | `extapi/monitor/r` |
  | getSystemActivityLogs | `/systemActivityLogs` (`from` required) | `extapi/monitor/r` |
  | getRecordings | `/recordings` | `extapi/metadata/r` |
  | getRecordingsForUser | `/recordings/user/{upn}` | `extapi/metadata/r` |
  | getRecordingsWithInsights | `/recordings/insights` | `extapi/metadata/r` + `extapi/insights/r` |
  | getRecordingsWithInsightsForUser | `/recordings/insights/user/{upn}` | `extapi/metadata/r` + `extapi/insights/r` |
  | getRecording | `/recordings/{id}` | `extapi/metadata/r` |
  | getRecordingWithInsights | `/recordings/{id}/insights` | `extapi/metadata/r` + `extapi/insights/r` |
  | getInsightContent | `/recordings/{id}/insights/{insightId}` | `extapi/insights/r` |
  | getTemplateContent | `/recordings/{id}/templates/{templateId}` | `extapi/insights/r` |
  | getTranscript | `/recordings/{id}/transcript` (`text/vtt`) | `extapi/vtt/r` |
- Pagination response shapes (verified in the spec):
  | Endpoint group | Items field | Page metadata | Numbering | Size param |
  |---|---|---|---|---|
  | recordings lists (4) | `recordings` | `pageRecord {page, pageSize, nextPage, previousPage, pagesCount, totalCount}` | 0-based | `limit` (≥1, default 10) |
  | auditLogs (spec only; live differs, see deviations below) | `userActivityLogs` | `pageRecord {…same}` | 0-based | `limit` (≥1, default 100) |
  | apiActivityLogs, systemActivityLogs | `data` | top-level `page, pageSize, nextPage, previousPage, pagesCount, totalCount` | 1-based (`page=0` → 400) | `pageSize` (1..100, default 10) |
- Known deviations from the published spec (verified by read-only live probes on 2026-11-28; the code follows live behaviour):
  - `GET /auditLogs` behaves like the activity logs, not as the spec documents: response is top-level `{data, page, pageSize, nextPage, previousPage, pagesCount, totalCount}` (not `{pageRecord, userActivityLogs}`); pages are 1-based (`page=0` → 400 INVALID_REQUEST, no `page` → page 1); the page size param is `pageSize` (`pageSize=2` → 2 rows), and the spec's `limit` is ignored (`limit=1` still returns 10 rows). `extractAuditLogs` still accepts the spec shape as a fallback.
  - `GET /apiActivityLogs` needs `from` in practice (400 without it) although the spec marks it optional; the tool defaults it to now minus 7 days.
  - Recordings lists match the spec (0-based, `limit`, `{pageRecord, recordings}`; `pageSize` → 400).
- Errors: `ErrorResponse {error: {code, description, request_id, timestamp}}` with codes INVALID_REQUEST(400), INVALID_CLIENT_CREDENTIALS(401), INSUFFICIENT_PERMISSIONS(403), RESOURCE_NOT_FOUND(404), RATE_LIMIT_EXCEEDED(429), INTERNAL_SERVER_ERROR(500). Token endpoint uses `TokenErrorResponse` (OAuth shape) and can also return 429.
- Array query params are repeated (`?ownersUpns=a&ownersUpns=b`).
- Toolchain: Node v26.13.1, npm 11.20.0.

## Development Approach
- **testing approach**: TDD (tests first), per the user's CLAUDE.md.
- complete each task fully before moving to the next; small, focused changes
- **CRITICAL: every task MUST include new/updated tests** for code changes in that task (success and error scenarios)
- **CRITICAL: all tests must pass before starting next task** - no exceptions
- **CRITICAL: update this plan file when scope changes during implementation**
- after each change run `npm run lint && npm run typecheck && npm test`
- **tests are never run in parallel**: developer agents run the suite one at a time, never concurrently with another agent's test run
- work on branch `feat/meeting-insights-mcp` in the git worktree `../meeting-insights-mcp-wt` (created outside the sandbox: `git worktree add` needs it), never on `main`
- no network in unit tests: `fetch` is injected and mocked; the live smoke test is opt-in (`MI_LIVE=1`), read-only, and run only when the user asks
- **fixtures come only from the spec's public examples or are hand-written**; live API responses are never saved to the repo
- Conventional Commits, one logical change per commit, commit/push only when the user asks

## Testing Strategy
- **unit tests** (vitest): config, logger, token manager, HTTP client, query building, error mapping, pagination, VTT conversion, each tool handler, resources, prompts.
- **protocol tests**: build the server with the SDK `InMemoryTransport`, connect an SDK `Client`, and assert `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get` end to end (fetch mocked).
- **bundle test**: spawn `dist/index.js`, send `initialize` over stdio, expect a valid response.
- **live smoke test**: `npm run smoke` (gated by `MI_LIVE=1`, run only when the user asks). Prints status and shapes only, never tokens or content.
- coverage via `@vitest/coverage-v8`, target ≥ 85% lines on `src/`.
- no UI → no browser e2e tests.

## Progress Tracking
- mark completed items with `[x]` immediately when done
- add newly discovered tasks with ➕ prefix
- document issues/blockers with ⚠️ prefix
- keep plan in sync with actual work done

## Solution Overview
- **Stack**: TypeScript (ESM, strict), `@modelcontextprotocol/sdk` (`McpServer`, stdio transport), `zod` input schemas, native `fetch`, vitest, eslint (typescript-eslint flat config) + prettier, esbuild bundle to one `dist/index.js`.
- **Layers** (one-way dependencies):
  1. `config`: reads and validates env vars.
  2. `auth/TokenManager`: gets, caches and refreshes the bearer token.
  3. `api/MeetingInsightsClient`: one typed method per API operation; query building, auth header, 401 retry, 429 backoff, error mapping; `paginate` helper.
  4. `tools/`, `resources`, `prompts`: thin MCP adapters over the client.
  5. `server.ts` (`createServer(deps)`, used by tests) and `index.ts` (stdio entry).
- **Key decisions**:
  - The token endpoint is not a tool (it would put a credential into the transcript). `check_connection` reports token validity/expiry and probes each scope instead.
  - One tool per API operation (12): a 1:1 map to the docs and scopes; each description names its exact scopes, so a 403 explains itself.
  - Auto-pagination is an option on list tools (`allPages: true`, capped by `maxItems`, default 100, max 1000), not separate tools. The pager walks page numbers itself (0- or 1-based per endpoint) and never follows `nextPage` URLs, so the bearer is only ever sent to the configured host. `nextPage`/`pagesCount` are read only as stop signals.
  - Tool results: one JSON text content block (no duplicated `structuredContent`). The transcript tool returns speaker-labelled plain text by default, or raw VTT with `format: "vtt"`.
  - Insight/template content is returned as the API delivers it (including HTML `content` when `contentType` is `text/html`), inside the JSON.
  - All tools are annotated `readOnlyHint: true`, `openWorldHint: true`.
  - API failures become MCP tool errors (`isError: true`) with code, HTTP status, description, `request_id` and, for 403, the scopes the tool needs.
  - stdout is reserved for the protocol; logs go to stderr with secrets and tokens redacted.
  - Hosts must be https FQDNs; `fetch` uses `redirect: "error"`, so neither the client secret nor the bearer is ever re-sent to another host.
  - The plugin ships a committed, **deterministic** bundle `dist/index.js` (no sourcemaps, no minify, version inlined at build time, no runtime read of `package.json`). `npm run check:dist` rebuilds to a temp dir and byte-compares, so a stale bundle fails the check.
  - Response types: only the fields the code reads are typed (page metadata, `recordings[].id/subject/startTime`, `userActivityLogs`, `data`, insight content). Everything else passes through as `unknown`.

## Technical Details
- **Env vars**
  | Var | Required | Default |
  |---|---|---|
  | `MeetingInsights_CLIENT_ID` | yes | – |
  | `MeetingInsights_CLIENT_SECRET` | yes | – |
  | `MeetingInsights_HOST` | yes | – (bare FQDN or `https://FQDN[/]`; normalized) |
  | `MeetingInsights_IAM_HOST` | no | `iam.audiocodesaas.com` |
  | `MeetingInsights_TIMEOUT_MS` | no | `30000` |
  | `MeetingInsights_LOG_LEVEL` | no | `info` |
  - An empty string counts as unset (the plugin's `${VAR:-}` expands to `""`).
  - Host validation rejects `http://`, userinfo (`user@host`), paths beyond `/`, query strings and ports; a malformed host is a config error.
  - Missing required vars: the server still starts (so `tools/list` works) and every tool returns a config error naming the missing variables.
- **TokenManager**: caches `{accessToken, expiresAt}`; refreshes when under 120 s remain; single-flight (concurrent callers share one request); `invalidate()` after an API 401, then one retry; `redirect: "error"`; maps `TokenErrorResponse`; a non-JSON body (e.g. WAF HTML 403) becomes a clear "token endpoint blocked or unreachable" error; a 429 follows the same capped backoff policy as the API.
- **Client request flow**: build URL on the configured host → `Authorization: Bearer` → `fetch` with `AbortSignal.timeout` and `redirect: "error"` → 401: invalidate and retry once → 429: honour `Retry-After` (seconds or HTTP-date) capped at 30 s, otherwise exponential backoff 1 s/2 s/4 s, max 3 retries, total wait ≤ 60 s, then `RATE_LIMIT_EXCEEDED` → non-2xx: parse `ErrorResponse` into `MeetingInsightsError {code, status, description, requestId}` → 2xx: JSON, or text for `text/vtt`.
- **Query building**: skip `undefined`; repeat arrays; booleans as `true`/`false`; ISO 8601 dates (zod `datetime({offset: true})`).
- **Validation bounds** (zod):
  - `limit` int ≥ 1 (the spec sets no maximum, so none is enforced); `page` int ≥ 0 for recordings, ≥ 1 for audit and activity logs; `pageSize` int 1..100 (audit logs use `pageSize`, not the spec's `limit`).
  - With `allPages: true`, any explicit `page` is the start page, the page size is 100 on every endpoint, and the result stops at `maxItems` (`truncated: true`).
- **Tools** (name → operation, inputs, scopes):
  | Tool | Operation | Inputs | Scopes |
  |---|---|---|---|
  | `check_connection` | token + probes | – | probes metadata (`/recordings?limit=1`), insights (`/recordings/insights?limit=1`), monitor (`/auditLogs?from=now-1h&pageSize=1`), vtt (only for the first recording whose `content.transcriptionInfo[].vttFiles.status == "Ready"`; the response body is cancelled right after the status is read and never logged; else "untested") and reports OK/403/error for each |
  | `list_recordings` | getRecordings | from, to, ownersUpns[], participants[], sharedExternalOnly, sharedWithOrgOnly, includeFailed, meetingStatus `ready\|edit`, systemMeetingId, withContent, limit, page, sortBy `startTime\|creatorName\|subject`, sortDirection `1\|-1`, allPages, maxItems | metadata |
  | `list_user_recordings` | getRecordingsForUser | upn + same | metadata |
  | `list_recordings_with_insights` | getRecordingsWithInsights | same | metadata + insights |
  | `list_user_recordings_with_insights` | getRecordingsWithInsightsForUser | upn + same | metadata + insights |
  | `get_recording` | getRecording | id | metadata |
  | `get_recording_insights` | getRecordingWithInsights | id | metadata + insights |
  | `get_insight_content` | getInsightContent | id, insightId | insights |
  | `get_template_content` | getTemplateContent | id, templateId | insights |
  | `get_transcript` | getTranscript | id, format `text\|vtt` | vtt |
  | `get_audit_logs` | getAuditLogs | from (required), to, userUpns[], item (string), activity (string), description, pageSize, page (1-based), sortDirection, sort (string), allPages, maxItems | monitor |
  | `get_system_activity_logs` | getSystemActivityLogs | from (required), to, logType (enum `LogType`), activityType (enum `SystemActivityType`), page, pageSize, sort, allPages, maxItems | monitor |
  | `get_api_activity_logs` | getApiActivityLogs | from (default now−7d, documented), to, action (lowercase enum `get\|post\|put\|delete\|patch\|head\|options\|connect\|trace` from the **query parameter**, not the `HttpAction` response schema), page, pageSize, sort, allPages, maxItems | monitor |
  - `item` / `activity` are free strings (spec: `string`, default `""`, its example uses `activity=login`); the known values from `AuditItem` / `AuditActivity` are listed in the description, not enforced.
  - Spec rules carried into descriptions:
    - `templateId` must be `systemTemplates[].id` from `get_recording_insights`, not its `templateId` field.
    - `insightId` is e.g. `systemSummaries[].id`.
    - Insights whose `recapStatus` is not `Ready` are not available yet (retry later).
    - On the `*_with_insights` lists, `from`/`to` filter on transcript/insight creation time, not meeting start.
    - Transcript is available when `content.transcriptionInfo[].vttFiles.status == "Ready"`.
- **Resources** (scheme `meeting-insights://`):
  - templates: `recordings/{id}` (JSON metadata), `recordings/{id}/insights` (JSON), `recordings/{id}/insights/{insightId}` (JSON), `recordings/{id}/templates/{templateId}` (JSON), `recordings/{id}/transcript` (`text/vtt`)
  - list callback on `recordings/{id}`: the 20 most recent recordings of the last 7 days (name = subject + start time). **Fail-soft**: any error, including missing config or a 403, returns `[]` and logs to stderr.
- **Prompts** (render instructions only, make no API calls):
  - `summarize_meeting(recordingId)`: summary, decisions, action items, open questions from insights + transcript
  - `action_items(recordingId)`: action items with owner and due date as a table
  - `meetings_digest(upn?, from?, to?)`: digest of a user's (or all) meetings in a period
  - `audit_review(from, to?)`: review audit + system activity logs for anomalies (failed logins, exports, deletes)
- **Plugin `.mcp.json`**: `node ${CLAUDE_PLUGIN_ROOT}/dist/index.js`, with an `env` block passing all 6 vars as `"${VAR:-}"`. A missing var then expands to an empty string instead of failing config parsing.
- **Versioning**: `package.json` `version` = `.claude-plugin/plugin.json` `version` = server version reported in `initialize` (inlined at build) = marketplace entry. A test enforces the first three.
- **Project layout**
  ```
  package.json, package-lock.json, tsconfig.json, eslint.config.js, .prettierrc, vitest.config.ts, .gitignore, .nvmrc
  src/index.ts            stdio entry
  src/server.ts           createServer(deps) -> McpServer
  src/config.ts
  src/logger.ts           ~30-line stderr logger with redaction
  src/auth/token-manager.ts
  src/api/errors.ts
  src/api/query.ts
  src/api/http.ts         request core (auth, retries, redirects, timeouts)
  src/api/recordings.ts   recording methods
  src/api/logs.ts         log methods
  src/api/paginate.ts
  src/api/types.ts        minimal types for fields the code reads
  src/transcript.ts       VTT -> speaker-labelled text
  src/tools/{result,connection,recordings,recording-detail,logs}.ts
  src/resources.ts
  src/prompts.ts
  test/**/*.test.ts, test/fixtures/*.json|*.vtt
  scripts/build.mjs, scripts/check-dist.mjs, scripts/smoke.ts
  .claude-plugin/plugin.json, .mcp.json
  dist/index.js           committed deterministic bundle
  ```

## What Goes Where
- **Implementation Steps** (`[ ]` checkboxes): code, tests and docs in this repo.
- **Post-Completion** (no checkboxes): live verification, push/PR, marketplace publishing, Trivy after merge.

## Implementation Steps

### Task 1: Bootstrap commit, worktree and project scaffold

**Files:**
- Create: `.gitignore` (in the bootstrap commit on `main`)
- Create: `package.json`, `tsconfig.json`, `eslint.config.js`, `.prettierrc`, `vitest.config.ts`, `.nvmrc`
- Create: `test/scaffold.test.ts`

- [x] **with user confirmation** (rule: no work on `main`, commit only when asked), make one bootstrap commit on `main` with only `.gitignore` (`node_modules/`, `coverage/`, `.env*`, `.boost/`, `.claude/`, `*.log`; not `dist/`), `docs/api/`, `docs/plans/`, staged explicitly by path (never `git add .`)
- [x] create worktree `../meeting-insights-mcp-wt` on branch `feat/meeting-insights-mcp` (outside the sandbox)
- [x] init `package.json` (`"type": "module"`, `"version": "0.1.0"`, `engines.node >=20`, scripts `build`, `check:dist`, `typecheck`, `lint`, `format`, `test`, `coverage`, `smoke`); deps `@modelcontextprotocol/sdk`, `zod`; dev deps `typescript`, `vitest`, `@vitest/coverage-v8`, `esbuild`, `tsx`, `eslint`, `typescript-eslint`, `prettier`, `@types/node`
- [x] strict `tsconfig.json` (NodeNext, `resolveJsonModule`), eslint flat config, prettier
- [x] write `test/scaffold.test.ts` (trivial test that proves vitest works)
- [x] run `npm run lint && npm run typecheck && npm test` - must pass before task 2

### Task 2: Config loading and validation

**Files:**
- Create: `src/config.ts`, `test/config.test.ts`

- [x] write tests first:
  - all vars present
  - host normalization: bare FQDN, `https://FQDN`, trailing slash
  - IAM default `iam.audiocodesaas.com`
  - timeout default; invalid timeout value
  - empty-string vars treated as unset
  - missing required vars reported by name (no throw)
- [x] write rejection tests: `http://host`, `user@host`, `host/path`, `host:8443`, `host?x=1`
- [x] test that the secret never appears in `JSON.stringify` / `String()` of the config object
- [x] implement `loadConfig(env)` → `{ok: true, config} | {ok: false, errors: string[]}`
- [x] run tests - must pass before task 3

### Task 3: Logger with redaction

**Files:**
- Create: `src/logger.ts`, `test/logger.test.ts`

- [x] write tests first: writes to stderr only (never stdout); level filtering; redacts the configured secret, `Bearer <token>` patterns and `access_token` / `refresh_token` / `id_token` / `client_secret` fields
- [x] implement a ~30-line leveled logger (no library)
- [x] run tests - must pass before task 4

### Task 4: Error model and query builder

**Files:**
- Create: `src/api/errors.ts`, `src/api/query.ts`, `test/api/errors.test.ts`, `test/api/query.test.ts`

- [x] write tests first:
  - `ErrorResponse` parsing for each of the 6 codes
  - `TokenErrorResponse` parsing
  - unknown / non-JSON / HTML body
  - `toToolError()` text includes code, status, description, request_id and optional required scopes
- [x] write query tests: skip undefined, repeated arrays, booleans, numbers, URL-encoding of UPNs with `@`/`+`
- [x] implement `MeetingInsightsError`, `parseErrorResponse`, `parseTokenError`, `buildQuery`
- [x] run tests - must pass before task 5

### Task 5: Token manager

**Files:**
- Create: `src/auth/token-manager.ts`, `test/auth/token-manager.test.ts`
- ➕ Create: `src/api/retry.ts`, `test/api/retry.test.ts` (shared 429 policy, reused by task 6)

- [x] write tests first (fake clock + mocked fetch):
  - POSTs the form body with the right fields to `https://{iam}/auth/api/v2/token`
  - `redirect: "error"` is set
  - caches the token; refreshes when under 120 s remain
  - single-flight under concurrent `getToken()`
  - `invalidate()` forces a refresh
  - `status()` exposes expiry, never the token
- [x] write error tests:
  - 400/401 `TokenErrorResponse` mapped to `MeetingInsightsError`
  - HTML 403 (WAF) → "token endpoint blocked or unreachable"
  - 429 with the capped backoff
  - timeout
- [x] implement `TokenManager`
- [x] run tests - must pass before task 6

### Task 6: HTTP request core (auth, retries, redirects, timeouts)

**Files:**
- Create: `src/api/http.ts`, `test/api/http.test.ts`
- ➕ Modify: `src/api/errors.ts` (`toToolError` omits `(HTTP 0)` for TIMEOUT/NETWORK_ERROR), `test/api/errors.test.ts`
- ➕ `apiPath` tagged template in `src/api/http.ts` percent-encodes path params; task 7 builds paths with it

- [x] write tests first:
  - Bearer header sent only to the configured host
  - `redirect: "error"`
  - JSON parse; `text/vtt` returned as a string
  - 401 → invalidate + single retry → success; second 401 → error
- [x] write retry/timeout tests (fake timers):
  - 429 with `Retry-After` seconds, with HTTP-date, and over the 30 s cap (fails fast)
  - 429 without the header → backoff, max 3 retries, total ≤ 60 s
  - 500 → `INTERNAL_SERVER_ERROR`
  - timeout → clear error
- [x] implement `createHttp({config, tokens, fetch, sleep, logger}).request<T>(path, query, {accept})`
- [x] run tests - must pass before task 7

### Task 7: Recording API methods (9)

**Files:**
- Create: `src/api/types.ts`, `src/api/recordings.ts`, `test/api/recordings.test.ts`
- Create: `test/fixtures/recordings-list.json`, `recording.json`, `recording-insights.json` (hand-written: the spec has no example), `insight-content.json`, `template-content.json`, `transcript.vtt`

- [x] build the fixtures from the spec's `example` blocks; replace any realistic-looking names/UPNs with `@example.com` placeholders
- [x] write tests first: for each method, the exact path, encoding of path params (`upn` with `@`, `id`) and query mapping
- [x] implement minimal types plus `listRecordings`, `listUserRecordings`, `listRecordingsWithInsights`, `listUserRecordingsWithInsights`, `getRecording`, `getRecordingWithInsights`, `getInsightContent`, `getTemplateContent`, `getTranscript`
- [x] run tests - must pass before task 8

### Task 8: Log API methods (3)

**Files:**
- Create: `src/api/logs.ts`, `test/api/logs.test.ts`
- Create: `test/fixtures/audit-logs.json`, `system-activity-logs.json`, `api-activity-logs.json`

- [x] build the fixtures from spec examples (placeholders only)
- [x] write tests first: paths and query mapping for `getAuditLogs`, `getSystemActivityLogs`, `getApiActivityLogs`; `from` passed through as given
- [x] implement the 3 methods
- [x] run tests - must pass before task 9

### Task 9: Pagination helper

**Files:**
- Create: `src/api/paginate.ts`, `test/api/paginate.test.ts`

- [x] write tests first, one fixture per response shape (recordings `pageRecord`, audit `pageRecord` + `userActivityLogs`, activity logs top-level `data`):
  - 0-based and 1-based walking from a given start page
  - stops on `pagesCount`, on `nextPage` null or empty (signal only), on an empty array, and at `maxItems`
  - reports `truncated` and `pagesFetched`
  - never fetches a URL taken from the response
- [x] implement `collectPages({fetchPage, startPage, maxItems, extract})` where `extract` returns `{items, page, pagesCount, nextPage}`
- [x] run tests - must pass before task 10

### Task 10: VTT to text conversion

**Files:**
- Create: `src/transcript.ts`, `test/transcript.test.ts`

- [x] write tests first:
  - `<v Speaker>` with and without a closing `</v>` (the spec example has none)
  - numeric cue identifiers
  - NOTE / STYLE blocks skipped
  - consecutive cues of the same speaker merged
  - `[hh:mm:ss]` timestamps
  - cues without a speaker
  - empty VTT; CRLF line endings
- [x] implement `vttToText(vtt)`
- [x] run tests - must pass before task 11

### Task 11: MCP server skeleton and check_connection tool

**Files:**
- Create: `src/server.ts`, `src/index.ts`, `src/tools/result.ts`, `src/tools/connection.ts`
- Create: `test/server.test.ts`, `test/tools/connection.test.ts`
- ➕ Create: `src/version.ts`, `src/globals.d.ts` (`__MI_VERSION__` declaration), `test/helpers.ts`, `test/index.test.ts` (stdio + SIGINT/SIGTERM)
- ➕ Modify: `src/api/http.ts` (`statusOnly` request option), `src/api/recordings.ts` (`probeTranscript`), with tests

- [x] write tests first (InMemoryTransport + SDK Client):
  - name/version reported (version from the build-time `define` constant `__MI_VERSION__`; under tests a fallback reads `package.json` via a static JSON import)
  - `tools/list` contains `check_connection`
  - missing config → `isError` naming the vars
- [x] write probe tests:
  - success → hosts, token expiry and per-scope probe results (OK / 403 / untested)
  - no token value in the output
- [x] implement `createServer({config, deps})`, the `toolResult()` / `toolError()` helpers, and stdio `index.ts` with graceful SIGINT/SIGTERM shutdown
- [x] run tests - must pass before task 12

### Task 12: Recording list tools (4)

**Files:**
- Create: `src/tools/recordings.ts`, `test/tools/recordings.test.ts`

- [x] write tests first:
  - rejects `limit: 0`, `page: -1`, bad enum, bad date
  - the right client method is chosen
  - `allPages` uses the pager with page size 100 and reports `truncated`
  - API error → `isError` with code, request_id and needed scopes
  - read-only annotations
  - each description names its exact scopes
- [x] implement `list_recordings`, `list_user_recordings`, `list_recordings_with_insights`, `list_user_recordings_with_insights` (shared filter schema; descriptions carry the spec rules from Technical Details)
- [x] run tests - must pass before task 13

### Task 13: Recording detail tools (5)

**Files:**
- Create: `src/tools/recording-detail.ts`, `test/tools/recording-detail.test.ts`

- [x] write tests first:
  - `get_recording`, `get_recording_insights`, `get_insight_content`, `get_template_content`: success, plus 404 `RESOURCE_NOT_FOUND`
  - `get_transcript` returns text by default and raw VTT with `format: "vtt"`
  - 403 message names `extapi/vtt/r`
  - descriptions state the `systemTemplates[].id`, `recapStatus` and `vttFiles.status` rules
- [x] implement the 5 tools
- [x] run tests - must pass before task 14

### Task 14: Monitoring log tools (3)

**Files:**
- Create: `src/tools/logs.ts`, `test/tools/logs.test.ts`

- [x] write tests first:
  - `from` required for audit and system logs
  - `get_api_activity_logs` without `from` sends now−7d (fake clock)
  - `pageSize` 0 and 101 rejected; `page: 0` rejected on the activity-log tools
  - `action` accepts lowercase only (`Get` rejected)
  - strict enums for `logType` / `activityType`; `item` / `activity` / `sort` accept free strings
  - 1-based `allPages`
  - error mapping
- [x] implement `get_audit_logs`, `get_system_activity_logs`, `get_api_activity_logs`
- [x] run tests - must pass before task 15

### Task 15: MCP resources

**Files:**
- Create: `src/resources.ts`, `test/resources.test.ts`

- [x] write tests first:
  - `resources/templates/list` returns the 5 templates
  - `resources/read` returns the right mimeType (`application/json` / `text/vtt`) and content
  - the list callback returns up to 20 recent recordings, and returns `[]` (with a stderr log) on API error, on 403 and on missing config
  - unknown id on read → MCP error with the API code
- [x] implement the resource templates and the list callback
- [x] run tests - must pass before task 16

### Task 16: MCP prompts

**Files:**
- Create: `src/prompts.ts`, `test/prompts.test.ts`

- [x] write tests first: `prompts/list` returns 4 prompts with argument schemas; `prompts/get` renders messages that reference the right tool names and arguments; required args enforced
- [x] implement `summarize_meeting`, `action_items`, `meetings_digest`, `audit_review`
- [x] run tests - must pass before task 17

### Task 17: Deterministic bundle and Claude Code plugin packaging

**Files:**
- Create: `scripts/build.mjs`, `scripts/check-dist.mjs`, `.claude-plugin/plugin.json`, `.mcp.json`
- Create: `dist/index.js` (generated, committed)
- Create: `test/packaging.test.ts`

- [x] write tests first:
  - `plugin.json` is valid; versions match (`package.json` = `plugin.json` = server version)
  - `.mcp.json` runs `node ${CLAUDE_PLUGIN_ROOT}/dist/index.js` and lists all 6 vars as `"${VAR:-}"`
  - the bundle contains no absolute `/Users/` paths and no `sourceMappingURL`
  - spawned `dist/index.js` answers `initialize` over stdio
- [x] implement the esbuild build:
  - single ESM file, node target, shebang
  - `createRequire(import.meta.url)` banner for CJS dependencies such as `ajv`
  - no sourcemap, no minify
  - version via `define` `__MI_VERSION__`
- [x] pin `esbuild` to an exact version and commit `package-lock.json`; steps that run `check:dist` start from `npm ci` (no CI in the repo yet; README in task 20 documents `npm ci` before `check:dist`)
- [x] implement `check:dist` (build to a temp dir, byte-compare with `dist/index.js`, non-zero exit on difference)
- [x] run `npm run build && npm run check:dist && npm test` - must pass before task 18

### Task 18: Live smoke test script

**Files:**
- Create: `scripts/smoke.ts`, `test/smoke-gate.test.ts`

- [x] write the gating test first: no network and exit 0 with a notice when `MI_LIVE` is unset
- [x] implement `npm run smoke`: token, `check_connection`, the first recording's metadata/insights/transcript (if any), each log endpoint over a 1-day window. Prints status and shape only, never tokens or meeting content.
- [x] live run deferred to orchestrator (needs user approval) — **ask the user before running it live**; confirm the `get_api_activity_logs` default `from` resolves the earlier 400 and adjust if not
- [x] run tests - must pass before task 19
- [x] ➕ live smoke finding: `GET /auditLogs` does not follow the spec (live: top-level `data`, 1-based `page`, `pageSize`; `limit` ignored). Fixed `AuditLogFilters` (`pageSize`), `AuditLogsPage` (activity-log shape, spec shape kept as fallback), `extractAuditLogs` (accepts both, `data` first), `get_audit_logs` (`page` ≥ 1, `pageSize` 1..100, allPages from page 1, result `{data, count, startPage, pagesFetched, truncated}`), the `check_connection` monitor probe and the smoke script (`pageSize: 1`), fixture `test/fixtures/audit-logs.json` (live shape); Context lists the known spec deviations

### Task 19: Verify acceptance criteria
- [x] verify all 12 data operations are reachable through a tool, and through a resource where listed
- [x] verify the edge cases: missing config, empty env vars, 401 refresh, 429 cap/backoff, 403 scope message, redirect refusal, empty results, pagination caps
- [x] run in order and show the output: `npm run lint && npm run typecheck && npm run build && npm run check:dist && npm test && npm run coverage` (≥ 85% lines on `src/`)
- [x] secret/PII scan before any push (trivy ran with embedded misconfig checks: the sandbox blocked the checks-bundle download; no findings):
  - `trivy fs --scanners secret,misconfig .`
  - `git grep -n -i -E "emea\.meetinginsights\.com|eyJ[a-zA-Z0-9]{10,}"` (tenant host only in docs/README, no JWTs)
  - real UPNs: none outside `@example.com`

### Task 20: [Final] Update documentation
- [x] write `README.md`:
  - what it does; env vars
  - install as a plugin, and manual `.mcp.json`
  - tools / resources / prompts with their scopes
  - troubleshooting: the WAF-blocked Front Door IAM URL, 403 scopes, apiActivityLogs `from`
- [x] write `CLAUDE.md`:
  - layers and TDD
  - run `npm run build && npm run check:dist` before every commit that touches `src/`
  - versions in sync (`package.json` = `plugin.json`); tests one at a time
  - no secrets, no live fixtures
- [x] move this plan to `docs/plans/completed/` (deferred to the orchestrator)

### ➕ Note: meeting-insights skill (added 2026-11-28 at the user's request)
- [x] skill `skills/meeting-insights/SKILL.md` (version 0.1.0) with 3 eval cases committed (`100ba44`)
- review deferred by the user until the MCP is done: run the skill-creator eval loop (with/without skill, grading, viewer) — orchestrator task, not a plan task section

## Post-Completion
*Items requiring manual intervention or external systems - no checkboxes, informational only*

**Manual verification**:
- run `npm run smoke` with `MI_LIVE=1` against the EMEA tenant (on user request)
- install the plugin locally in Claude Code and call each tool once
- confirm the API application in Meeting Insights has all 4 scopes (`extapi/monitor/r`, `extapi/metadata/r`, `extapi/insights/r`, `extapi/vtt/r`)

**External system updates**:
- push the branch and open a PR to `main` (on user request; the repo already exists and is public)
- tag `v0.1.0`, then publish through the `marketplace-cc` agent to `oleggohman/cc-things`, with the marketplace version equal to `package.json`
- after the merge to `main`: `trivy fs --scanners vuln,secret,misconfig .` and fix the findings

# CLAUDE.md

Conventions for agents working on this repository. See `README.md` for what the server does and how to install it.

## What this is

A read-only stdio MCP server for the AudioCodes Meeting Insights Integration API v1, shipped as a Claude Code plugin. The source of truth for paths, parameters, enums and response shapes is `docs/api/meeting-insights-openapi.json`, except for the known deviations below.

## Layers

Dependencies point one way only:

```
config → auth → api → tools / resources / prompts → server → index
```

- `src/config.ts`: reads and validates the `MeetingInsights_*` env vars, the only config source. Pure: takes `env` as its argument.
- As a plugin, `.mcp.json` fills the credential and host vars from the `userConfig` in `.claude-plugin/plugin.json` (`${user_config.*}`); `test/packaging.test.ts` keeps the two in sync.
- `src/auth/token-manager.ts`: client-credentials token, cache, refresh, single-flight.
- `src/api/`: HTTP core (`http.ts`: auth, 401 retry, 429 backoff, `redirect: "error"`, timeouts), errors, query building, paging, one typed method per operation.
- `src/tools/`, `src/resources.ts`, `src/prompts.ts`: the MCP surface. They talk to the API only through the injected client.
- `src/server.ts`: `createServer(deps)`. All I/O comes in through `deps`, so it is testable.
- `src/index.ts`: the only place that wires the real `process.env`, `fetch`, logger and stdio transport.

Keep logic out of `index.ts`. New behaviour goes in the lowest layer that owns it.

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

The server reads its version from `package.json` at build time, so rebuild `dist/` after a bump. `test/packaging.test.ts` checks all three.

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

# Gateway mode: per-user access behind LiteLLM — design

Status: approved · 2026-11-29

## Intent and why

The MCP server calls the Meeting Insights Integration API with the organization's API keys (client ID/secret). Those keys can read **every** meeting in the tenant. That is fine when a person runs the server on their own machine with keys they were given, but not when the server is shared behind the company's LiteLLM gateway: every gateway user would see everyone's meetings.

Requirement (security, not convenience): when the server runs behind LiteLLM, each caller sees **only their own meetings**, identified by their **LiteLLM user email**. In production LiteLLM sits behind the company proxy that authenticates users with Okta, so LiteLLM's user identity is reliable.

AudioCodes does not offer user-scoped Integration API tokens (tested 2026-11-29: a portal user token is authenticated but gets `403 INSUFFICIENT_PERMISSIONS` on `/recordings` and `/auditLogs` because it lacks the `extapi/*` scopes). So the server keeps using the **same org API keys as today** and enforces the per-user rule itself.

## Goals

- Two modes, one package and bundle:
  - **local (stdio)** — today's behaviour, unchanged: whoever has the API keys sees all meetings and all tools.
  - **gateway (HTTP)** — for running behind LiteLLM: every request must carry a LiteLLM-signed identity; the server returns only that user's data.
- The filter is the LiteLLM user **email** only.
- All logic lives in this MCP server, covered by its test suite.

## Non-goals

- No changes to LiteLLM's code and no LiteLLM plugin. (LiteLLM gets configuration only — see "LiteLLM configuration".)
- No Okta, Entra ID or other IdP validation inside the MCP; no use of groups, roles or other claims.
- ~~No admin or "see everything" role in gateway mode.~~ Replaced after e2e, see "Change after e2e: optional admin callers".
- No user-scoped AudioCodes tokens.

## Anti-goals (failure even if it "works")

- Any gateway-mode path that returns another user's recordings, insights, transcripts or logs.
- Falling back to full access when the identity is missing, invalid or expired.
- Revealing whether a recording that is not the caller's exists (an error must look the same as "not found").
- Weakening local stdio mode.

## Approaches considered

1. **Filter inside LiteLLM with a custom plugin** (pre/post MCP-call hooks rewrite arguments and check results). Rejected: the user does not want LiteLLM altered, and security rules would live in untested gateway code; endpoints without owner data (transcript, insight content) could not be checked without extra lookups in the plugin.
2. **MCP enforces, LiteLLM's built-in `mcp_jwt_signer` guardrail provides the identity — chosen.** LiteLLM 1.113 ships a guardrail that signs every outbound MCP request with a short-lived RS256 JWT (`Authorization: Bearer …`, claims `iss`, `aud`, `sub`, `email`, `scope`, `exp`) and publishes its public keys at `/.well-known/jwks.json`. The MCP verifies the token and takes the caller from `email`. Configuration only on the LiteLLM side; the identity cannot be forged by users because only LiteLLM holds the signing key.
3. **Standard MCP OAuth against Entra ID / Okta in the MCP.** Rejected: needs an IdP app registration and duplicates the authentication LiteLLM already has from Okta.
4. **Trust a user header forwarded by LiteLLM.** Rejected: forwarded client headers are set by the client and can be spoofed.

## Design

### Mode selection

- `MeetingInsights_MODE` = `local` (default) or `gateway`. Anything else is a configuration error.
- `local`: stdio transport exactly as today.
- `gateway`: Streamable HTTP transport; stdio is not started.

### Gateway transport

- Streamable HTTP (MCP SDK `StreamableHTTPServerTransport`), **stateless**: a fresh `McpServer` per request, bound to that request's caller. This keeps identities from leaking across requests.
- Listens on `MeetingInsights_HTTP_HOST` (default `0.0.0.0`, for a container) and `MeetingInsights_HTTP_PORT` (default `8080`), MCP endpoint `POST /mcp`, unauthenticated `GET /healthz` returning `ok` (no data).
- Plain HTTP inside the private Docker network; TLS is the network's/proxy's job (documented).

### Identity (every `/mcp` request)

Settings, all required in gateway mode (startup fails with a clear error naming the missing ones):

| Variable | Example |
|---|---|
| `MeetingInsights_AUTH_JWKS_URL` | `http://litellm:4000/.well-known/jwks.json` |
| `MeetingInsights_AUTH_ISSUER` | the `issuer` set in the LiteLLM guardrail |
| `MeetingInsights_AUTH_AUDIENCE` | the `audience` set in the LiteLLM guardrail, e.g. `meeting-insights` |
| `MeetingInsights_GATEWAY_SECRET` | long random value, also set as a `static_headers` entry on the `meeting_insights` server in LiteLLM (≥ 32 characters) |

**Replay protection (call made after the builder check):** the LiteLLM guardrail signs requests to *every* HTTP MCP server it calls, including third-party ones (this LiteLLM also has `iru` and `apilayer`). Such a server could replay a caller's token here within its lifetime. So every `/mcp` request must also carry `X-MeetingInsights-Gateway-Secret` matching `MeetingInsights_GATEWAY_SECRET` (constant-time compare). LiteLLM sends it only to this server via `static_headers`; a replayed token without it gets 401. The identity still comes only from the token's `email`.

Verification: `Authorization: Bearer <jwt>` → signature against the JWKS (RS256 only; `none`/HS* rejected), `iss` and `aud` exact match, `exp` (and `nbf` if present) with ≤ 60 s clock skew, and a non-empty `email` claim. The caller is `email` in canonical form (`canonicalEmail`: surrounding ASCII spaces removed, only A-Z lower-cased); an `email` with other whitespace, a control or format character, or text that is not NFKC-normalized is refused with 401, never folded onto another address. Any verification failure → HTTP 401 with a generic message and `WWW-Authenticate: Bearer`; nothing reaches the tools. The one exception is a token that passes every check but has no (or an empty) `email` claim: it is authentic but names no caller, so it is treated like an unsigned request (discovery only, see below) and gets 401 for every other method. JWKS keys are cached and refetched on an unknown `kid` (rate-limited).

**Unsigned discovery (changed after e2e: LiteLLM health checks are unsigned).** LiteLLM's `mcp_jwt_signer` signs only requests with a user context; its server health check and the upstream session handshake carry the `static_headers` (the secret) but no `Authorization`. So a request with a valid secret and *no* `Authorization` header is allowed only if every JSON-RPC message in the body (single or batch) is `initialize`, `notifications/initialized`, `ping` or `tools/list`; anything else → 401. It is served by a per-request server with `access: {mode: "gateway"}`, a non-email placeholder caller, an API whose every method throws `NOT_PERMITTED` and no token, so it returns the same static 10-tool list and cannot reach data. A present `Authorization` header must still verify: a bad signature, an expired token, a wrong `iss`, `aud` or `alg`, an unknown `kid` or a malformed `email` is 401 even for discovery methods (no downgrade). Only a token that verifies and merely lacks an `email` claim (LiteLLM's dashboard listing, the proxy admin, keys without a user email) is served the same discovery-only server; it is never admin. No method that returns caller or tenant data may be added to the discovery allowlist. Order: secret → token (if present) → body (size limit, 413) → JSON parse (400) → method allowlist (if unsigned).

The existing API key settings (`MeetingInsights_CLIENT_ID`, `_CLIENT_SECRET`, `_HOST`, `_IAM_HOST`, `_TIMEOUT_MS`, `_LOG_LEVEL`) are unchanged and still required/defaulted as today.

### Access rules in gateway mode (caller = `email`)

| Tool / resource | Rule |
|---|---|
| `list_recordings`, `list_recordings_with_insights` | Served through the per-user endpoints `/recordings/user/{email}` and `/recordings/insights/user/{email}`; other filters still apply within that set. |
| `list_user_recordings`, `list_user_recordings_with_insights` | `upn` must equal the caller (ASCII case-insensitive), else a "not permitted" tool error. |
| `get_recording`, `get_recording_insights`, `get_insight_content`, `get_template_content`, `get_transcript` | Allowed only when the caller is the recording's owner (`meetingOwner.email`) or in `participants[].email`, checked with `GET /recordings/{id}` before the call. Otherwise the same error as a missing recording (`RESOURCE_NOT_FOUND`). |
| `get_audit_logs`, `get_system_activity_logs`, `get_api_activity_logs` | Not registered (absent from `tools/list`); a call is refused. |
| `check_connection` | Allowed; reports `mode: "gateway"` and the caller email; scope probes as today. |
| Resources `meeting-insights://recordings/{id}…` | Same rules as the matching tools; the list callback lists the caller's recent recordings. |
| Prompts | `audit_review` not registered; the others unchanged. |

Ownership checks use the org keys, like every other call. A short in-memory cache (caller + recording id, ≤ 60 s) avoids repeating the check within one conversation turn.

### LiteLLM configuration (ops, not code)

```yaml
guardrails:
  - guardrail_name: "mcp-jwt-signer"
    litellm_params:
      guardrail: mcp_jwt_signer
      mode: "pre_mcp_call"
      default_on: true
      issuer: "https://litellm.internal"
      audience: "meeting-insights"
      ttl_seconds: 300

mcp_servers:
  meeting_insights:
    url: "http://meeting-insights:8080/mcp"
    transport: "http"
    static_headers:
      X-MeetingInsights-Gateway-Secret: "os.environ/MEETING_INSIGHTS_GATEWAY_SECRET"
```

The MCP container runs on the LiteLLM network with the API keys and the three `MeetingInsights_AUTH_*` values. Each user calls LiteLLM with their own key/SSO identity (never the master key), so the signed `email` is theirs.

### Packaging

- A `Dockerfile` (Node 22 Alpine, runs `node dist/index.js`, non-root, `MeetingInsights_MODE=gateway`) and a compose example; the bundle stays the single committed `dist/index.js`.
- New runtime dependency for JWT/JWKS verification (`jose`, MIT), bundled; `THIRD_PARTY_NOTICES` updated.
- Version 0.3.0. The Claude Code plugin stays local mode.

## Constraints

- Public repo: no secrets, tenant data or real emails in tests/fixtures.
- TDD; tests one run at a time; JWT tests use locally generated RSA keys served from a local JWKS.
- End-to-end tests against the user's local LiteLLM (Docker Compose in litellm_proxy) with a test user; LiteLLM config is changed only together with the user.

## Verified facts (live, read-only, 2026-11-29)

- `/recordings/user/{email}` and `/recordings/insights/user/{email}` return recordings the user **owns or attended** (a meeting the test user only attended was returned). This matches the single-recording rule.
- `participants[]` entries carry `email` (all sampled entries), next to `userId`, `displayName`, `isExternal`, `name`, `azureOid`; `meetingOwner` carries `email`.
- The recordings list endpoints reject `limit` above 50 (`400 INVALID_REQUEST`). Fixed separately in 0.2.3; gateway mode inherits the fix.

## Calls made after the builder check

- **Lists vs single recordings:** both use "owner or participant", consistent with the verified per-user endpoint. Recordings only *shared* with a user (neither owner nor participant) are not visible in gateway mode — documented.
- **Email = UPN:** no alias mapping (the rule is "LiteLLM email only"). A user whose LiteLLM/Okta email differs from their Meeting Insights UPN sees empty lists and "not found" — documented as a limitation; `check_connection` shows the caller email so it is easy to spot.
- **Replay protection:** gateway secret header in addition to the token (see Identity).
- **Missing `email` claim:** the end-to-end check runs against the user's local LiteLLM (test user created there, `mcp_jwt_signer` guardrail enabled together with the user once the code is ready). If the signed token carries no `email` for a normal virtual-key or SSO user, the work stops and is reported; no fallback to `sub` or other claims.

## Change after e2e: optional admin callers (user request)

Replaces the "no admin role" non-goal.

- `MeetingInsights_GATEWAY_ADMIN_EMAILS` (optional, gateway mode only): comma-separated emails in the same canonical form as the caller (`canonicalEmail`), empty entries dropped; every entry must be a well-formed email (exactly one `@`, non-empty local part and domain, no whitespace, control or format characters, NFKC-normalized), else a config error naming the variable. Default empty: nobody is admin. No real address is ever committed; docs and tests use `admin@example.com`.
- A caller whose verified JWT `email` (canonical form) exactly equals a listed entry is served like local mode: the org-wide API, all 13 tools including the log tools, all 4 prompts including `audit_review`, unfiltered resources. `ServerDeps.access` is `{mode: "gateway-admin", caller}`; `check_connection` reports `mode: "gateway-admin"` and the caller and runs the local probes.
- The decision is made in `buildRequestDeps` (`src/gateway/http.ts`) only. `createServer` accepts gateway-admin access only with a gateway config whose admin list contains the caller, and still refuses an unscoped API in plain gateway mode.
- Discovery requests (no token, or a signed token without `email`) never reach `buildRequestDeps` and are never admin. Plus-tags, other subdomains and look-alike letters of another script do not match; compatibility look-alikes (the Kelvin sign, fullwidth letters), invisible characters and non-space whitespace are refused at verification (401), because Unicode-aware `trim()`/`toLowerCase()` would fold them onto the listed address. Only A-Z is case-folded; other letters compare exactly.
- Logged at info as "admin caller" once per request, without the email (email at debug only).
- Trust: the email is only as trustworthy as LiteLLM's user records; whoever can edit LiteLLM users can become an admin. Documented in the README.

## Open for the builder
- Exact `jose` API usage, JWKS cache sizing, and HTTP server wiring are the builder's call.
- Confirm the claim set of LiteLLM's signer in the running version end-to-end (a real LiteLLM container on labdock with the guardrail enabled, a test user with an email).

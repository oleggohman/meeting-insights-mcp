import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { createHttp } from "../../src/api/http.js";
import { createLogsApi } from "../../src/api/logs.js";
import { createRecordingsApi } from "../../src/api/recordings.js";
import { TokenManager } from "../../src/auth/token-manager.js";
import { loadConfig, type Config } from "../../src/config.js";
import type { MeetingInsightsApi, ServerDeps } from "../../src/server.js";
import { connect, GATEWAY_CALLER, gatewayDeps, memoryLogger, resultText } from "../helpers.js";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const TOKEN = "eyJSECRET-ACCESS-TOKEN-VALUE";
const CLIENT_SECRET = "client-secret-value";
const MEETING_TEXT = "Confidential meeting words";

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
}

function validConfig(): Config {
  const result = loadConfig({
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: CLIENT_SECRET,
    MeetingInsights_HOST: "https://api.example.com/",
    MeetingInsights_IAM_HOST: "iam.example.com",
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const forbidden = () =>
  json(
    { error: { code: "INSUFFICIENT_PERMISSIONS", description: "Scope missing", request_id: "rq" } },
    403,
  );

interface Routes {
  token?: () => Response;
  recordings?: () => Response;
  withContent?: () => Response;
  insights?: () => Response;
  audit?: () => Response;
  transcript?: () => Response;
}

/** Real TokenManager + HTTP core + API methods over a fetch routed by URL. */
function realDeps(routes: Routes = {}, config: Config = validConfig()) {
  let transcriptCancelled = false;
  const transcriptBody = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`WEBVTT\n\n00:00.000 --> 00:01.000\n`));
          controller.enqueue(new TextEncoder().encode(`<v Alice>${MEETING_TEXT}\n`));
        },
        cancel() {
          transcriptCancelled = true;
        },
      }),
      { status: 200, headers: { "content-type": "text/vtt" } },
    );
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === "iam.example.com") {
      return (routes.token ?? (() => json({ access_token: TOKEN, expires_in: 900 })))();
    }
    const path = url.pathname.replace("/api/integration/v1", "");
    if (path === "/recordings" && url.searchParams.get("withContent") === "true") {
      return (routes.withContent ?? (() => json(fixture("recordings-list.json"))))();
    }
    if (path === "/recordings") {
      return (routes.recordings ?? (() => json(fixture("recordings-list.json"))))();
    }
    if (path === "/recordings/insights") {
      return (routes.insights ?? (() => json(fixture("recordings-list.json"))))();
    }
    if (path === "/auditLogs") return (routes.audit ?? (() => json(fixture("audit-logs.json"))))();
    if (path.endsWith("/transcript")) return (routes.transcript ?? transcriptBody)();
    throw new Error(`unexpected URL ${url.href}`);
  });
  const typedFetch = fetch as unknown as typeof globalThis.fetch;
  const now = () => NOW;
  const tokens = new TokenManager({ config, fetch: typedFetch, now });
  const http = createHttp({ config, tokens, fetch: typedFetch, now, sleep: async () => {} });
  const api = { ...createRecordingsApi(http), ...createLogsApi(http) };
  const logger = memoryLogger();
  const deps: ServerDeps = { config: { ok: true, config }, api, tokens, logger, now };
  return { deps, fetch, logger, cancelled: () => transcriptCancelled };
}

async function check(deps: ServerDeps) {
  const { client, close } = await connect(deps);
  const result = await client.callTool({ name: "check_connection", arguments: {} });
  await close();
  const text = resultText(result);
  return { result, text, report: JSON.parse(text) as Report };
}

interface Report {
  hosts: { api: string; iam: string };
  token: { status: string; hasToken?: boolean; expiresAt?: string; expiresInSeconds?: number };
  scopes: Record<string, { status: string; probe: string; httpStatus?: number; detail?: string }>;
}

describe("check_connection (real client, mocked fetch)", () => {
  it("reports hosts, token expiry and OK for every scope", async () => {
    const { deps, fetch, cancelled } = realDeps();
    const { result, report } = await check(deps);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeUndefined();
    expect(report.hosts).toEqual({ api: "api.example.com", iam: "iam.example.com" });
    expect(Object.keys(report)).toEqual(["hosts", "token", "scopes"]);
    expect(report.token).toEqual({
      status: "OK",
      hasToken: true,
      expiresAt: "2026-06-15T12:15:00.000Z",
      expiresInSeconds: 900,
    });
    expect(Object.keys(report.scopes)).toEqual([
      "extapi/metadata/r",
      "extapi/insights/r",
      "extapi/monitor/r",
      "extapi/vtt/r",
    ]);
    for (const scope of Object.values(report.scopes)) expect(scope.status).toBe("OK");

    const urls = fetch.mock.calls.map(([u]) => String(u));
    expect(urls).toContain("https://api.example.com/api/integration/v1/recordings?limit=1");
    expect(urls).toContain(
      "https://api.example.com/api/integration/v1/recordings/insights?limit=1",
    );
    expect(urls).toContain(
      "https://api.example.com/api/integration/v1/auditLogs?from=2026-06-15T11%3A00%3A00.000Z&pageSize=1",
    );
    expect(urls).toContain(
      "https://api.example.com/api/integration/v1/recordings/6a326751f941c53dcb066327/transcript",
    );
    // The transcript body is cancelled, never read.
    expect(cancelled()).toBe(true);
  });

  it("never outputs or logs the token, the client secret or meeting content", async () => {
    const { deps, logger } = realDeps();
    const { text } = await check(deps);
    const logs = logger.lines.join("\n");
    for (const haystack of [text, logs]) {
      expect(haystack).not.toContain(TOKEN);
      expect(haystack).not.toContain(CLIENT_SECRET);
      expect(haystack).not.toContain(MEETING_TEXT);
      expect(haystack).not.toContain("Weekly Sync");
      expect(haystack).not.toContain("user.one@example.com");
    }
  });

  it("reports FORBIDDEN for a 403 and keeps probing the other scopes", async () => {
    const { deps } = realDeps({ insights: forbidden, audit: forbidden, transcript: forbidden });
    const { result, report } = await check(deps);
    expect(result.isError).toBeFalsy();
    expect(report.scopes["extapi/metadata/r"]!.status).toBe("OK");
    for (const scope of ["extapi/insights/r", "extapi/monitor/r", "extapi/vtt/r"]) {
      expect(report.scopes[scope]).toMatchObject({ status: "FORBIDDEN", httpStatus: 403 });
      expect(report.scopes[scope]!.detail).toContain("INSUFFICIENT_PERMISSIONS");
    }
  });

  it("reports ERROR <code> for other API failures", async () => {
    const { deps } = realDeps({
      audit: () =>
        json(
          { error: { code: "INTERNAL_SERVER_ERROR", description: "oops", request_id: "r" } },
          500,
        ),
    });
    const { report } = await check(deps);
    expect(report.scopes["extapi/monitor/r"]).toMatchObject({
      status: "ERROR INTERNAL_SERVER_ERROR",
      httpStatus: 500,
    });
  });

  it("vtt is UNTESTED when no listed recording has a Ready transcript", async () => {
    const list = JSON.parse(fixture("recordings-list.json")) as {
      recordings: Array<{
        content: { transcriptionInfo: Array<{ vttFiles: { status: string } }> };
      }>;
    };
    for (const r of list.recordings) r.content.transcriptionInfo[0]!.vttFiles.status = "Processing";
    const { deps, fetch } = realDeps({ withContent: () => json(list) });
    const { report } = await check(deps);
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
    expect(report.scopes["extapi/vtt/r"]!.detail).toMatch(/Ready/);
    expect(fetch.mock.calls.some(([u]) => String(u).endsWith("/transcript"))).toBe(false);
  });

  it("vtt is UNTESTED when the metadata probe fails", async () => {
    const { deps, fetch } = realDeps({ recordings: forbidden });
    const { report } = await check(deps);
    expect(report.scopes["extapi/metadata/r"]!.status).toBe("FORBIDDEN");
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
    const withContent = fetch.mock.calls.some(([u]) => String(u).includes("withContent=true"));
    expect(withContent).toBe(false);
  });

  it("vtt is UNTESTED when there are no recordings", async () => {
    const empty = { pageRecord: { page: 0, pagesCount: 0, totalCount: 0 }, recordings: [] };
    const { deps } = realDeps({ withContent: () => json(empty) });
    const { report } = await check(deps);
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
  });

  it("token failure: token ERROR, all scopes UNTESTED, no API call", async () => {
    const { deps, fetch } = realDeps({
      token: () => json({ error: "invalid_client", error_description: "bad credentials" }, 401),
    });
    const { result, report, text } = await check(deps);
    expect(result.isError).toBeFalsy();
    expect(report.token.status).toBe("ERROR");
    expect(text).toContain("invalid_client");
    expect(text).not.toContain(CLIENT_SECRET);
    for (const scope of Object.values(report.scopes)) expect(scope.status).toBe("UNTESTED");
    const apiCalls = fetch.mock.calls.filter(([u]) => String(u).includes("api.example.com"));
    expect(apiCalls).toHaveLength(0);
  });
});

describe("check_connection (fake client)", () => {
  function fakeDeps(api: Partial<MeetingInsightsApi>): ServerDeps {
    return {
      config: { ok: true, config: validConfig() },
      api: api as MeetingInsightsApi,
      tokens: {
        getToken: async () => TOKEN,
        status: () => ({
          hasToken: true,
          expiresAt: "2026-06-15T12:15:00.000Z",
          expiresInSeconds: 900,
        }),
      },
      logger: memoryLogger(),
      now: () => NOW,
    };
  }

  it("rejects an unknown argument without running any probe", async () => {
    const api = {
      listRecordings: vi.fn(async () => ({ recordings: [] })),
      listRecordingsWithInsights: vi.fn(async () => ({ recordings: [] })),
      getAuditLogs: vi.fn(async () => ({ data: [] })),
      probeTranscript: vi.fn(async () => 200),
    };
    const { client, close } = await connect(fakeDeps(api));
    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: "check_connection",
      arguments: { verbose: true },
    });
    await close();
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("verbose");
    for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled();
    // The listed schema is an empty object that allows no extra properties.
    const schema = tools.find((t) => t.name === "check_connection")!.inputSchema;
    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
  });

  it("still runs when the call carries no arguments at all", async () => {
    const api = {
      listRecordings: vi.fn(async () => ({ recordings: [] })),
      listRecordingsWithInsights: vi.fn(async () => ({ recordings: [] })),
      getAuditLogs: vi.fn(async () => ({ data: [] })),
      probeTranscript: vi.fn(async () => 200),
    };
    const { client, close } = await connect(fakeDeps(api));
    const result = await client.callTool({ name: "check_connection" });
    await close();
    expect(result.isError).toBeFalsy();
    expect((JSON.parse(resultText(result)) as Report).token.status).toBe("OK");
  });

  it("uses the injected clock for the audit window and page size 1 probes", async () => {
    const api = {
      listRecordings: vi.fn(async () => ({ recordings: [] })),
      listRecordingsWithInsights: vi.fn(async () => ({ recordings: [] })),
      getAuditLogs: vi.fn(async () => ({ data: [] })),
      probeTranscript: vi.fn(async () => 200),
    };
    const { report } = await check(fakeDeps(api));
    expect(api.listRecordings).toHaveBeenNthCalledWith(1, { limit: 1 });
    expect(api.listRecordings).toHaveBeenNthCalledWith(2, { limit: 10, withContent: true });
    expect(api.listRecordingsWithInsights).toHaveBeenCalledWith({ limit: 1 });
    expect(api.getAuditLogs).toHaveBeenCalledWith({
      from: "2026-06-15T11:00:00.000Z",
      pageSize: 1,
    });
    expect(api.probeTranscript).not.toHaveBeenCalled();
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
  });

  it("maps timeouts and unexpected errors to ERROR without HTTP status", async () => {
    const timeout = new MeetingInsightsError({ code: "TIMEOUT", status: 0, description: "slow" });
    const api = {
      listRecordings: vi.fn(async () => {
        throw timeout;
      }),
      listRecordingsWithInsights: vi.fn(async () => {
        throw new TypeError("bad shape");
      }),
      getAuditLogs: vi.fn(async () => ({})),
    };
    const { report } = await check(fakeDeps(api));
    expect(report.scopes["extapi/metadata/r"]!.status).toBe("ERROR TIMEOUT");
    expect(report.scopes["extapi/metadata/r"]!.httpStatus).toBeUndefined();
    expect(report.scopes["extapi/insights/r"]!.status).toBe("ERROR UNKNOWN");
    expect(report.scopes["extapi/insights/r"]!.detail).toContain("bad shape");
    expect(report.scopes["extapi/monitor/r"]!.status).toBe("OK");
  });

  it("vtt is UNTESTED with a detail when listing recordings with content fails", async () => {
    let calls = 0;
    const api = {
      listRecordings: vi.fn(async () => {
        calls += 1;
        if (calls === 2)
          throw new MeetingInsightsError({ code: "X", status: 500, description: "d" });
        return { recordings: [] };
      }),
      listRecordingsWithInsights: vi.fn(async () => ({})),
      getAuditLogs: vi.fn(async () => ({})),
    };
    const { report } = await check(fakeDeps(api));
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
    expect(report.scopes["extapi/vtt/r"]!.detail).toContain("X");
  });
});

describe("check_connection (gateway mode)", () => {
  const RECORDINGS = JSON.parse(fixture("recordings-list.json")) as {
    recordings: Array<{ id: string }>;
  };
  const RECORDING = JSON.parse(fixture("recording.json")) as { id: string };

  function underlying() {
    return {
      listRecordings: vi.fn(async () => RECORDINGS),
      listRecordingsWithInsights: vi.fn(async () => RECORDINGS),
      listUserRecordings: vi.fn(async (..._args: unknown[]) => RECORDINGS),
      listUserRecordingsWithInsights: vi.fn(async (..._args: unknown[]) => RECORDINGS),
      getRecording: vi.fn(async (..._args: unknown[]) => RECORDING),
      probeTranscript: vi.fn(async (..._args: unknown[]) => 200),
      getAuditLogs: vi.fn(async () => ({ data: [] })),
    };
  }

  it("reports mode, caller, hosts, token and scopes; monitor is UNTESTED", async () => {
    const api = underlying();
    const { result, report, text } = await check(gatewayDeps(api, { now: () => NOW }));
    expect(result.isError).toBeFalsy();
    const full = report as Report & { mode?: string; caller?: string };
    expect(Object.keys(full)).toEqual(["mode", "caller", "hosts", "token", "scopes"]);
    expect(full.mode).toBe("gateway");
    expect(full.caller).toBe(GATEWAY_CALLER);
    expect(full.hosts).toEqual({ api: "api.example.com", iam: "iam.example.com" });
    expect(full.token.status).toBe("OK");
    expect(full.scopes["extapi/metadata/r"]!.status).toBe("OK");
    expect(full.scopes["extapi/insights/r"]!.status).toBe("OK");
    // No log endpoint is called, so none is advertised as the probe.
    expect(full.scopes["extapi/monitor/r"]).toEqual({
      status: "UNTESTED",
      probe: "none (the log endpoints are not called in gateway mode)",
      detail: "not available in gateway mode",
    });
    expect(text).not.toContain("auditLogs");
    expect(full.scopes["extapi/vtt/r"]!.status).toBe("OK");
    // Probes name the per-user endpoints they really call.
    expect(full.scopes["extapi/metadata/r"]!.probe).toBe("GET /recordings/user/{caller}?limit=1");
    expect(full.scopes["extapi/insights/r"]!.probe).toBe(
      "GET /recordings/insights/user/{caller}?limit=1",
    );
    // Never the token or the gateway secret.
    expect(text).not.toContain("gateway-secret-value");
    expect(text).not.toContain(TOKEN);
  });

  it("probes only through the caller's scope and never calls the log API", async () => {
    const api = underlying();
    await check(gatewayDeps(api, { now: () => NOW }));
    expect(api.listRecordings).not.toHaveBeenCalled();
    expect(api.listRecordingsWithInsights).not.toHaveBeenCalled();
    expect(api.listUserRecordings).toHaveBeenNthCalledWith(1, GATEWAY_CALLER, { limit: 1 });
    expect(api.listUserRecordings).toHaveBeenNthCalledWith(2, GATEWAY_CALLER, {
      limit: 10,
      withContent: true,
    });
    expect(api.listUserRecordingsWithInsights).toHaveBeenCalledWith(GATEWAY_CALLER, { limit: 1 });
    // The vtt probe goes through the access check for the caller's own recording.
    expect(api.getRecording).toHaveBeenCalledWith(RECORDING.id);
    expect(api.probeTranscript).toHaveBeenCalledWith(RECORDING.id);
    expect(api.getAuditLogs).not.toHaveBeenCalled();
  });

  it("vtt probe skips recordings the caller neither owns nor attends", async () => {
    const api = underlying();
    const foreign = {
      recordings: RECORDINGS.recordings.map((r) => ({
        ...r,
        meetingOwner: { email: "someone.else@example.com" },
        participants: [],
      })),
    };
    api.listUserRecordings.mockImplementation(async () => foreign as never);
    const { report } = await check(gatewayDeps(api, { now: () => NOW }));
    expect(report.scopes["extapi/vtt/r"]!.status).toBe("UNTESTED");
    expect(api.probeTranscript).not.toHaveBeenCalled();
  });

  it("token failure: mode and caller still reported, all scopes UNTESTED", async () => {
    const api = underlying();
    const d = gatewayDeps(api);
    d.tokens = {
      getToken: async () => {
        throw new MeetingInsightsError({ code: "AUTH_FAILED", status: 401, description: "no" });
      },
      status: () => ({ hasToken: false }),
    };
    const { report } = await check(d);
    const full = report as Report & { mode?: string; caller?: string };
    expect(full.mode).toBe("gateway");
    expect(full.caller).toBe(GATEWAY_CALLER);
    expect(full.token.status).toBe("ERROR");
    for (const scope of Object.values(full.scopes)) expect(scope.status).toBe("UNTESTED");
    expect(full.scopes["extapi/monitor/r"]!.probe).toBe(
      "none (the log endpoints are not called in gateway mode)",
    );
    expect(JSON.stringify(full)).not.toContain("auditLogs");
    expect(api.listUserRecordings).not.toHaveBeenCalled();
  });
});

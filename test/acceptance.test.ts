// Acceptance: every data operation is reachable end to end (MCP tool/resource -> real API
// client -> HTTP request on the wire) with only fetch mocked, plus empty results and empty env.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttp } from "../src/api/http.js";
import { createLogsApi } from "../src/api/logs.js";
import { createRecordingsApi } from "../src/api/recordings.js";
import { TokenManager } from "../src/auth/token-manager.js";
import { loadConfig } from "../src/config.js";
import type { ServerDeps } from "../src/server.js";
import { connect, memoryLogger, resultText } from "./helpers.js";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const BASE = "/api/integration/v1";
const UPN = "user@example.com";
// Path segments are percent-encoded, so @ goes out as %40 (see test/api/http.test.ts).
const UPN_PATH = encodeURIComponent(UPN);
const FROM = "2026-06-01T00:00:00Z";

const ENV = {
  MeetingInsights_CLIENT_ID: "client-id",
  MeetingInsights_CLIENT_SECRET: "client-secret",
  MeetingInsights_HOST: "api.example.com",
  MeetingInsights_IAM_HOST: "iam.example.com",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const EMPTY_PAGE = { page: 0, pageSize: 100, nextPage: null, pagesCount: 0, totalCount: 0 };

/** Fake API that answers every endpoint with an empty but valid body; records each request. */
function fakeFetch() {
  const requests: Array<{ method: string; host: string; path: string }> = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ method: init?.method ?? "GET", host: url.host, path: url.pathname });
    if (url.host === "iam.example.com") return json({ access_token: "tok", expires_in: 900 });
    const path = url.pathname.slice(BASE.length);
    if (path.endsWith("/transcript")) {
      return new Response("WEBVTT\n\n00:00.000 --> 00:01.000\n<v A>Hi\n", {
        status: 200,
        headers: { "content-type": "text/vtt" },
      });
    }
    if (path.startsWith("/recordings/rec1")) return json({ id: "rec1" });
    if (path.startsWith("/recordings")) return json({ pageRecord: EMPTY_PAGE, recordings: [] });
    return json({ data: [], page: 1, pageSize: 100, nextPage: null, pagesCount: 0, totalCount: 0 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

function realDeps(env: Record<string, string>, fetch: typeof globalThis.fetch): ServerDeps {
  const config = loadConfig(env);
  const logger = memoryLogger();
  const now = () => NOW;
  if (!config.ok) return { config, logger, now };
  const tokens = new TokenManager({ config: config.config, logger, fetch, now });
  const http = createHttp({ config: config.config, tokens, logger, fetch, now });
  return {
    config,
    tokens,
    api: { ...createRecordingsApi(http), ...createLogsApi(http) },
    logger,
    now,
  };
}

// The 12 data operations (spec operationId -> tool, args, wire path). getAccessToken is internal.
const TOOL_OPERATIONS = [
  ["getRecordings", "list_recordings", {}, "/recordings"],
  ["getRecordingsForUser", "list_user_recordings", { upn: UPN }, `/recordings/user/${UPN_PATH}`],
  ["getRecordingsWithInsights", "list_recordings_with_insights", {}, "/recordings/insights"],
  [
    "getRecordingsWithInsightsForUser",
    "list_user_recordings_with_insights",
    { upn: UPN },
    `/recordings/insights/user/${UPN_PATH}`,
  ],
  ["getRecording", "get_recording", { id: "rec1" }, "/recordings/rec1"],
  [
    "getRecordingWithInsights",
    "get_recording_insights",
    { id: "rec1" },
    "/recordings/rec1/insights",
  ],
  [
    "getInsightContent",
    "get_insight_content",
    { id: "rec1", insightId: "ins1" },
    "/recordings/rec1/insights/ins1",
  ],
  [
    "getTemplateContent",
    "get_template_content",
    { id: "rec1", templateId: "tpl1" },
    "/recordings/rec1/templates/tpl1",
  ],
  ["getTranscript", "get_transcript", { id: "rec1" }, "/recordings/rec1/transcript"],
  ["getAuditLogs", "get_audit_logs", { from: FROM }, "/auditLogs"],
  ["getSystemActivityLogs", "get_system_activity_logs", { from: FROM }, "/systemActivityLogs"],
  ["getApiActivityLogs", "get_api_activity_logs", {}, "/apiActivityLogs"],
] as const;

const RESOURCE_OPERATIONS = [
  ["getRecording", "meeting-insights://recordings/rec1", "/recordings/rec1"],
  [
    "getRecordingWithInsights",
    "meeting-insights://recordings/rec1/insights",
    "/recordings/rec1/insights",
  ],
  [
    "getInsightContent",
    "meeting-insights://recordings/rec1/insights/ins1",
    "/recordings/rec1/insights/ins1",
  ],
  [
    "getTemplateContent",
    "meeting-insights://recordings/rec1/templates/tpl1",
    "/recordings/rec1/templates/tpl1",
  ],
  ["getTranscript", "meeting-insights://recordings/rec1/transcript", "/recordings/rec1/transcript"],
] as const;

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe("acceptance: all 12 data operations end to end", () => {
  it("exposes exactly one tool per data operation plus check_connection", async () => {
    session = await connect(realDeps(ENV, fakeFetch().fetch));
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["check_connection", ...TOOL_OPERATIONS.map(([, tool]) => tool)].sort(),
    );
  });

  it.each(TOOL_OPERATIONS)("%s via tool %s (%j) hits GET %s", async (_op, tool, args, path) => {
    const { fetch, requests } = fakeFetch();
    session = await connect(realDeps(ENV, fetch));
    const result = await session.client.callTool({ name: tool, arguments: args });
    expect(result.isError).toBeFalsy();
    const api = requests.filter((r) => r.host === "api.example.com");
    expect(api).toEqual([{ method: "GET", host: "api.example.com", path: BASE + path }]);
  });

  it.each(RESOURCE_OPERATIONS)("%s via resource %s hits GET %s", async (_op, uri, path) => {
    const { fetch, requests } = fakeFetch();
    session = await connect(realDeps(ENV, fetch));
    const result = await session.client.readResource({ uri });
    expect(result.contents).toHaveLength(1);
    const api = requests.filter((r) => r.host === "api.example.com");
    expect(api).toEqual([{ method: "GET", host: "api.example.com", path: BASE + path }]);
  });
});

describe("acceptance: empty results", () => {
  it.each([
    ["list_recordings", {}, "recordings"],
    ["list_user_recordings_with_insights", { upn: UPN }, "recordings"],
    ["get_audit_logs", { from: FROM }, "data"],
    ["get_system_activity_logs", { from: FROM }, "data"],
    ["get_api_activity_logs", {}, "data"],
  ] as const)(
    "%s with allPages on an empty tenant returns count 0, not truncated",
    async (tool, args, key) => {
      const { fetch, requests } = fakeFetch();
      session = await connect(realDeps(ENV, fetch));
      const result = await session.client.callTool({
        name: tool,
        arguments: { ...args, allPages: true },
      });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(resultText(result))).toMatchObject({
        [key]: [],
        count: 0,
        pagesFetched: 1,
        truncated: false,
      });
      expect(requests.filter((r) => r.host === "api.example.com")).toHaveLength(1);
    },
  );

  it("the recordings resource list is empty on an empty tenant", async () => {
    session = await connect(realDeps(ENV, fakeFetch().fetch));
    const { resources } = await session.client.listResources();
    expect(resources).toEqual([]);
  });
});

describe("acceptance: empty env vars (as .mcp.json ${VAR:-} expands them)", () => {
  it("starts, lists tools and returns a config error naming the required vars, without fetching", async () => {
    const { fetch, requests } = fakeFetch();
    const empty = {
      MeetingInsights_CLIENT_ID: "",
      MeetingInsights_CLIENT_SECRET: "",
      MeetingInsights_HOST: "",
      MeetingInsights_IAM_HOST: "",
      MeetingInsights_TIMEOUT_MS: "",
      MeetingInsights_LOG_LEVEL: "",
    };
    session = await connect(realDeps(empty, fetch));
    const { tools } = await session.client.listTools();
    expect(tools).toHaveLength(13);
    const result = await session.client.callTool({ name: "list_recordings", arguments: {} });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    for (const name of ["CLIENT_ID", "CLIENT_SECRET"]) {
      expect(text).toContain(`MeetingInsights_${name}`);
    }
    // MeetingInsights_HOST is optional: empty falls back to the default host.
    expect(text).not.toContain("MeetingInsights_HOST");
    expect(requests).toEqual([]);
  });
});

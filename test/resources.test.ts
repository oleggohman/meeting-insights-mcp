import { readFileSync } from "node:fs";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../src/api/errors.js";
import { loadConfig, type Config } from "../src/config.js";
import type { MeetingInsightsApi, ServerDeps } from "../src/server.js";
import { connect, GATEWAY_CALLER, gatewayDeps, memoryLogger } from "./helpers.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const RECORDING = JSON.parse(fixture("recording.json")) as unknown;
const RECORDING_INSIGHTS = JSON.parse(fixture("recording-insights.json")) as unknown;
const INSIGHT_CONTENT = JSON.parse(fixture("insight-content.json")) as unknown;
const TEMPLATE_CONTENT = JSON.parse(fixture("template-content.json")) as unknown;
const RECORDINGS_LIST = JSON.parse(fixture("recordings-list.json")) as {
  recordings: Array<{ id: string; subject: string; startTime: string }>;
};
const TRANSCRIPT_VTT = fixture("transcript.vtt");

const NOW = Date.parse("2026-06-12T00:00:00Z");
const SEVEN_DAYS_AGO = "2026-06-05T00:00:00.000Z";
const SECRET = "client-secret-value";

function validConfig(): Config {
  const result = loadConfig({
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: SECRET,
    MeetingInsights_HOST: "api.example.com",
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

function fakeApi() {
  return {
    listRecordings: vi.fn(async (..._args: unknown[]) => RECORDINGS_LIST as unknown),
    getRecording: vi.fn(async (..._args: unknown[]) => RECORDING),
    getRecordingWithInsights: vi.fn(async (..._args: unknown[]) => RECORDING_INSIGHTS),
    getInsightContent: vi.fn(async (..._args: unknown[]) => INSIGHT_CONTENT),
    getTemplateContent: vi.fn(async (..._args: unknown[]) => TEMPLATE_CONTENT),
    getTranscript: vi.fn(async (..._args: unknown[]) => TRANSCRIPT_VTT),
  };
}
type FakeApi = ReturnType<typeof fakeApi>;

function deps(api: FakeApi, logger = memoryLogger()): ServerDeps {
  return {
    config: { ok: true, config: validConfig() },
    api: api as unknown as MeetingInsightsApi,
    tokens: { getToken: async () => "token", status: () => ({ hasToken: true }) } as never,
    logger,
    now: () => NOW,
  };
}

function missingConfigDeps(logger = memoryLogger()): ServerDeps {
  const result = loadConfig({});
  if (result.ok) throw new Error("expected a config error");
  return { config: result, logger, now: () => NOW };
}

async function withClient<T>(
  d: ServerDeps,
  fn: (client: Awaited<ReturnType<typeof connect>>["client"]) => Promise<T>,
) {
  const { client, close } = await connect(d);
  try {
    return await fn(client);
  } finally {
    await close();
  }
}

async function readError(d: ServerDeps, uri: string): Promise<McpError> {
  return withClient(d, async (client) => {
    try {
      await client.readResource({ uri });
    } catch (error) {
      return error as McpError;
    }
    throw new Error("expected readResource to fail");
  });
}

const BASE = "meeting-insights://recordings";

describe("resources/templates/list", () => {
  it("returns the five templates with their mime types", async () => {
    const { resourceTemplates } = await withClient(deps(fakeApi()), (c) =>
      c.listResourceTemplates(),
    );
    const byUri = Object.fromEntries(resourceTemplates.map((t) => [t.uriTemplate, t]));
    expect(Object.keys(byUri).sort()).toEqual(
      [
        `${BASE}/{id}`,
        `${BASE}/{id}/insights`,
        `${BASE}/{id}/insights/{insightId}`,
        `${BASE}/{id}/templates/{templateId}`,
        `${BASE}/{id}/transcript`,
      ].sort(),
    );
    expect(byUri[`${BASE}/{id}/transcript`]!.mimeType).toBe("text/vtt");
    for (const t of resourceTemplates) {
      if (!t.uriTemplate.endsWith("/transcript")) expect(t.mimeType).toBe("application/json");
      expect(t.name).toBeTruthy();
      expect(t.description).toBeTruthy();
    }
  });
});

describe("resources/read", () => {
  const JSON_CASES = [
    { uri: `${BASE}/rec-1`, method: "getRecording", args: ["rec-1"], body: RECORDING },
    {
      uri: `${BASE}/rec-1/insights`,
      method: "getRecordingWithInsights",
      args: ["rec-1"],
      body: RECORDING_INSIGHTS,
    },
    {
      uri: `${BASE}/rec-1/insights/sum_5c1a2b3d`,
      method: "getInsightContent",
      args: ["rec-1", "sum_5c1a2b3d"],
      body: INSIGHT_CONTENT,
    },
    {
      uri: `${BASE}/rec-1/templates/tpl-1`,
      method: "getTemplateContent",
      args: ["rec-1", "tpl-1"],
      body: TEMPLATE_CONTENT,
    },
  ] as const;

  it.each(JSON_CASES)("$uri returns application/json from $method", async (spec) => {
    const api = fakeApi();
    const { contents } = await withClient(deps(api), (c) => c.readResource({ uri: spec.uri }));
    expect(contents).toHaveLength(1);
    const [content] = contents as Array<{ uri: string; mimeType: string; text: string }>;
    expect(content!.uri).toBe(spec.uri);
    expect(content!.mimeType).toBe("application/json");
    expect(JSON.parse(content!.text)).toEqual(spec.body);
    expect(api[spec.method]).toHaveBeenCalledTimes(1);
    expect(api[spec.method]).toHaveBeenCalledWith(...spec.args);
    expect(api.listRecordings).not.toHaveBeenCalled();
  });

  it("an empty 2xx body reads as JSON null, never as a block without text", async () => {
    const api = fakeApi();
    api.getRecording.mockResolvedValue(undefined);
    const { contents } = await withClient(deps(api), (c) =>
      c.readResource({ uri: `${BASE}/rec-1` }),
    );
    expect((contents[0] as { text: string }).text).toBe("null");
  });

  it("transcript returns the raw VTT as text/vtt", async () => {
    const api = fakeApi();
    const uri = `${BASE}/rec-1/transcript`;
    const { contents } = await withClient(deps(api), (c) => c.readResource({ uri }));
    expect(contents).toEqual([{ uri, mimeType: "text/vtt", text: TRANSCRIPT_VTT }]);
    expect(api.getTranscript).toHaveBeenCalledWith("rec-1");
  });

  it("URL-decodes the template variables before calling the client", async () => {
    const api = fakeApi();
    const id = "a/b c?d#e%f";
    const insightId = "sum/1 2";
    const uri = `${BASE}/${encodeURIComponent(id)}/insights/${encodeURIComponent(insightId)}`;
    await withClient(deps(api), (c) => c.readResource({ uri }));
    expect(api.getInsightContent).toHaveBeenCalledWith(id, insightId);

    const api2 = fakeApi();
    await withClient(deps(api2), (c) =>
      c.readResource({ uri: `${BASE}/${encodeURIComponent(id)}` }),
    );
    expect(api2.getRecording).toHaveBeenCalledWith(id);
  });

  it("rejects a malformed percent-encoding with an MCP error, without calling the API", async () => {
    const api = fakeApi();
    const error = await readError(deps(api), `${BASE}/bad%ZZid`);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toMatch(/invalid/i);
    expect(api.getRecording).not.toHaveBeenCalled();
  });

  it("unknown id: MCP error with the API code and request_id", async () => {
    const api = fakeApi();
    api.getRecording.mockRejectedValue(
      new MeetingInsightsError({
        code: "RESOURCE_NOT_FOUND",
        status: 404,
        description: "Recording not found",
        requestId: "req-404",
      }),
    );
    const error = await readError(deps(api), `${BASE}/missing`);
    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(-32002);
    expect(error.message).toContain("RESOURCE_NOT_FOUND");
    expect(error.message).toContain("req-404");
  });

  it("403 on transcript: MCP error with the code and the needed scope", async () => {
    const api = fakeApi();
    api.getTranscript.mockRejectedValue(
      new MeetingInsightsError({
        code: "INSUFFICIENT_PERMISSIONS",
        status: 403,
        description: "forbidden",
        requestId: "req-403",
      }),
    );
    const error = await readError(deps(api), `${BASE}/rec-1/transcript`);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toContain("INSUFFICIENT_PERMISSIONS");
    expect(error.message).toContain("req-403");
    expect(error.message).toContain("extapi/vtt/r");
  });

  it("a thrown non-API error becomes an MCP error without the secret or token", async () => {
    const api = fakeApi();
    api.getRecordingWithInsights.mockRejectedValue(new Error("socket hang up"));
    const error = await readError(deps(api), `${BASE}/rec-1/insights`);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toContain("socket hang up");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("token");
  });

  it("missing config: MCP error naming the missing variables", async () => {
    const error = await readError(missingConfigDeps(), `${BASE}/rec-1`);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toContain("MeetingInsights_CLIENT_ID");
    expect(error.message).toContain("MeetingInsights_CLIENT_SECRET");
    expect(error.message).not.toContain("MeetingInsights_HOST");
  });
});

describe("resources/list", () => {
  it("lists the recent recordings of the last 7 days", async () => {
    const api = fakeApi();
    const { resources } = await withClient(deps(api), (c) => c.listResources());
    expect(api.listRecordings).toHaveBeenCalledTimes(1);
    expect(api.listRecordings).toHaveBeenCalledWith({
      from: SEVEN_DAYS_AGO,
      limit: 20,
      sortBy: "startTime",
      sortDirection: -1,
    });
    const first = RECORDINGS_LIST.recordings[0]!;
    expect(resources).toHaveLength(RECORDINGS_LIST.recordings.length);
    expect(resources[0]).toMatchObject({
      uri: `${BASE}/${first.id}`,
      mimeType: "application/json",
    });
    expect(resources[0]!.name).toContain(first.subject);
    expect(resources[0]!.name).toContain(first.startTime);
    // Each entry has its own title and description, not the template's "Recording metadata".
    for (const [i, resource] of resources.entries()) {
      const recording = RECORDINGS_LIST.recordings[i]!;
      expect(resource.title).toBe(resource.name);
      expect(resource.title).not.toBe("Recording metadata");
      expect(resource.description).toContain(`${BASE}/${recording.id}/insights`);
      expect(resource.description).toContain(`${BASE}/${recording.id}/transcript`);
    }
    expect(new Set(resources.map((r) => r.title)).size).toBe(resources.length);
  });

  it("caps the list at 20, encodes ids and skips recordings without an id", async () => {
    const api = fakeApi();
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: i === 0 ? "a/b c" : `rec-${i}`,
      subject: i === 1 ? null : `Meeting ${i}`,
      startTime: "2026-06-11T09:00:00Z",
    }));
    api.listRecordings.mockResolvedValue({ recordings: [{ subject: "no id" }, ...many] });
    const { resources } = await withClient(deps(api), (c) => c.listResources());
    expect(resources).toHaveLength(20);
    expect(resources[0]!.uri).toBe(`${BASE}/a%2Fb%20c`);
    expect(resources[1]!.name).toBeTruthy();
    expect(resources.some((r) => r.name.includes("no id"))).toBe(false);
  });

  it("listed URIs can be read back", async () => {
    const api = fakeApi();
    api.listRecordings.mockResolvedValue({
      recordings: [{ id: "a/b c", subject: "S", startTime: "2026-06-11T09:00:00Z" }],
    });
    await withClient(deps(api), async (c) => {
      const { resources } = await c.listResources();
      await c.readResource({ uri: resources[0]!.uri });
    });
    expect(api.getRecording).toHaveBeenCalledWith("a/b c");
  });

  it("handles a page without recordings", async () => {
    const api = fakeApi();
    api.listRecordings.mockResolvedValue({});
    const { resources } = await withClient(deps(api), (c) => c.listResources());
    expect(resources).toEqual([]);
  });

  const FAILURES = [
    {
      name: "API error",
      error: new MeetingInsightsError({
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        description: "boom",
        requestId: "req-500",
      }),
    },
    {
      name: "403",
      error: new MeetingInsightsError({
        code: "INSUFFICIENT_PERMISSIONS",
        status: 403,
        description: "forbidden",
      }),
    },
    { name: "network/thrown error", error: new TypeError("fetch failed") },
  ];

  it.each(FAILURES)("fail-soft on $name: [] and a stderr warning", async ({ error }) => {
    const api = fakeApi();
    api.listRecordings.mockRejectedValue(error);
    const logger = memoryLogger();
    const { resources } = await withClient(deps(api, logger), (c) => c.listResources());
    expect(resources).toEqual([]);
    const warnings = logger.lines.filter((l) => l.startsWith("warn "));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/resource/i);
    expect(warnings[0]).not.toContain(SECRET);
  });

  it("fail-soft on missing config: [] and a warning naming the variables", async () => {
    const logger = memoryLogger();
    const { resources } = await withClient(missingConfigDeps(logger), (c) => c.listResources());
    expect(resources).toEqual([]);
    const warnings = logger.lines.filter((l) => l.startsWith("warn "));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("MeetingInsights_CLIENT_ID");
  });

  it("does not log meeting content on failure", async () => {
    const api = fakeApi();
    api.listRecordings.mockRejectedValue(
      new MeetingInsightsError({ code: "INTERNAL_SERVER_ERROR", status: 500, description: "x" }),
    );
    const logger = memoryLogger();
    await withClient(deps(api, logger), (c) => c.listResources());
    for (const line of logger.lines) {
      expect(line).not.toContain("Weekly Sync");
      expect(line).not.toContain("example.com");
    }
  });
});

describe("resources in gateway mode", () => {
  const OWN = RECORDINGS_LIST.recordings[0]!;
  const FOREIGN_OWNER = { email: "someone.else@example.com" };
  const REAL_404 = () =>
    new MeetingInsightsError({
      code: "RESOURCE_NOT_FOUND",
      status: 404,
      description: "Recording rec-x does not exist",
      requestId: "req-404-example",
      timestamp: "2026-06-12T00:00:00Z",
    });

  function underlying() {
    return {
      ...fakeApi(),
      listUserRecordings: vi.fn(async (..._args: unknown[]) => ({
        ...RECORDINGS_LIST,
        recordings: [
          OWN,
          { ...OWN, id: "foreign-1", subject: "Not yours", meetingOwner: FOREIGN_OWNER },
        ],
      })),
    };
  }

  it("the list callback lists only the caller's recordings via the user endpoint", async () => {
    const api = underlying();
    const { resources } = await withClient(gatewayDeps(api, { now: () => NOW }), (c) =>
      c.listResources(),
    );
    expect(resources.map((r) => r.uri)).toEqual([`${BASE}/${OWN.id}`]);
    expect(api.listRecordings).not.toHaveBeenCalled();
    expect(api.listUserRecordings).toHaveBeenCalledWith(GATEWAY_CALLER, {
      from: SEVEN_DAYS_AGO,
      limit: 20,
      sortBy: "startTime",
      sortDirection: -1,
    });
  });

  const URIS = [
    `${BASE}/rec-x`,
    `${BASE}/rec-x/insights`,
    `${BASE}/rec-x/insights/sum_5c1a2b3d`,
    `${BASE}/rec-x/templates/tpl-1`,
    `${BASE}/rec-x/transcript`,
  ];

  it.each(URIS)("a denied read of %s is the same MCP error as a real 404", async (uri) => {
    const denied = underlying();
    denied.getRecording.mockImplementation(async () => ({ ...OWN, meetingOwner: FOREIGN_OWNER }));
    const deniedError = await readError(gatewayDeps(denied), uri);

    const missing = underlying();
    missing.getRecording.mockImplementation(async () => {
      throw REAL_404();
    });
    const missingError = await readError(gatewayDeps(missing), uri);

    expect(deniedError).toBeInstanceOf(McpError);
    expect(deniedError.code).toBe(-32002);
    expect(missingError.code).toBe(-32002);
    expect(deniedError.message).toBe(missingError.message);
    expect(deniedError.message).not.toContain("req-404-example");
    expect(deniedError.message).not.toContain("someone.else");
    // The by-id content call is never made when the access check fails.
    for (const api of [denied, missing]) {
      expect(api.getInsightContent).not.toHaveBeenCalled();
      expect(api.getTemplateContent).not.toHaveBeenCalled();
      expect(api.getTranscript).not.toHaveBeenCalled();
    }
  });

  it("an allowed read returns the recording", async () => {
    const api = underlying();
    const { contents } = await withClient(gatewayDeps(api), (c) =>
      c.readResource({ uri: `${BASE}/${OWN.id}` }),
    );
    expect(JSON.parse((contents[0] as { text: string }).text)).toEqual(RECORDING);
  });
});

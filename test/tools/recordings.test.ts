import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import type { RecordingsPage } from "../../src/api/types.js";
import { loadConfig, type Config } from "../../src/config.js";
import type { MeetingInsightsApi, ServerDeps } from "../../src/server.js";
import {
  connect,
  GATEWAY_ADMIN,
  GATEWAY_CALLER,
  gatewayConfig,
  gatewayDeps,
  memoryLogger,
  resultText,
} from "../helpers.js";

const LIST_PAGE = JSON.parse(
  readFileSync(new URL("../fixtures/recordings-list.json", import.meta.url), "utf8"),
) as RecordingsPage;

const METADATA = "extapi/metadata/r";
const INSIGHTS = "extapi/insights/r";

function validConfig(): Config {
  const result = loadConfig({
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: "client-secret",
    MeetingInsights_HOST: "api.example.com",
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

/** A page of `count` synthetic recordings, numbered from `page * size`. */
function page(pageNo: number, count: number, pagesCount: number): RecordingsPage {
  const isLast = pageNo + 1 >= pagesCount;
  return {
    pageRecord: {
      page: pageNo,
      pageSize: 100,
      nextPage: isLast ? null : `https://api.example.com/next?page=${pageNo + 1}`,
      previousPage: null,
      pagesCount,
      totalCount: pagesCount * 100,
    },
    recordings: Array.from({ length: count }, (_, i) => ({ id: `r${pageNo * 100 + i}` })),
  };
}

function fakeApi() {
  const list = () => vi.fn(async (..._args: unknown[]) => LIST_PAGE);
  const api = {
    listRecordings: list(),
    listUserRecordings: list(),
    listRecordingsWithInsights: list(),
    listUserRecordingsWithInsights: list(),
  };
  return api;
}

function deps(api: ReturnType<typeof fakeApi>): ServerDeps {
  return {
    config: { ok: true, config: validConfig() },
    api: api as unknown as MeetingInsightsApi,
    tokens: { getToken: async () => "token", status: () => ({ hasToken: true }) } as never,
    logger: memoryLogger(),
  };
}

async function call(api: ReturnType<typeof fakeApi>, name: string, args: Record<string, unknown>) {
  const { client, close } = await connect(deps(api));
  const result = await client.callTool({ name, arguments: args });
  await close();
  return result;
}

const TOOLS = [
  { name: "list_recordings", method: "listRecordings", user: false, scopes: [METADATA] },
  { name: "list_user_recordings", method: "listUserRecordings", user: true, scopes: [METADATA] },
  {
    name: "list_recordings_with_insights",
    method: "listRecordingsWithInsights",
    user: false,
    scopes: [METADATA, INSIGHTS],
  },
  {
    name: "list_user_recordings_with_insights",
    method: "listUserRecordingsWithInsights",
    user: true,
    scopes: [METADATA, INSIGHTS],
  },
] as const;

const baseArgs = (user: boolean) => (user ? { upn: "user.one@example.com" } : {});

describe("recording list tools: listing", () => {
  it("lists the four tools with read-only annotations and their exact scopes", async () => {
    const { client, close } = await connect(deps(fakeApi()));
    const { tools } = await client.listTools();
    await close();
    for (const spec of TOOLS) {
      const tool = tools.find((t) => t.name === spec.name);
      expect(tool, spec.name).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      const description = tool!.description!;
      for (const scope of spec.scopes) expect(description).toContain(scope);
      if (spec.scopes.length === 1) expect(description).not.toContain(INSIGHTS);
      if (spec.name.endsWith("_with_insights")) {
        expect(description).toMatch(/transcript\/insight creation time, not meeting start/);
      }
      const props = (tool!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(props)).toEqual(
        expect.arrayContaining(["from", "to", "limit", "page", "allPages", "maxItems"]),
      );
      if (spec.user) {
        expect(tool!.inputSchema.required).toContain("upn");
      }
      // The API's default window is documented where the model reads it.
      expect(description).toMatch(/Without `from`\/`to` the API returns the last 7 days/);
      const described = props as Record<string, { description?: string }>;
      expect(described.from!.description).toMatch(/API default: 7 days before `to`/);
      expect(described.to!.description).toMatch(/API default: now/);
      // The live API rejects limit > 50 (the spec sets no maximum).
      expect(described.limit!.description).toMatch(/max 50/);
      expect(described.allPages!.description).toMatch(/50 per page/);
      expect(description).toMatch(/pages of 50/);
      expect(description).not.toMatch(/pages of 100/);
    }
  });
});

describe("recording list tools: wording per mode", () => {
  type Listed = { description?: string; inputSchema: object };
  const TENANT_WIDE = /of the tenant|of one user|\(GET \/recordings(\/insights)?\)/;

  async function listed(d: ServerDeps): Promise<Record<string, Listed>> {
    const { client, close } = await connect(d);
    const { tools } = await client.listTools();
    await close();
    return Object.fromEntries(tools.map((t) => [t.name, t]));
  }
  const upnText = (tool: Listed) =>
    (tool.inputSchema as { properties: { upn: { description: string } } }).properties.upn
      .description;

  it("local mode describes tenant-wide and per-user lists", async () => {
    const tools = await listed(deps(fakeApi()));
    expect(tools.list_recordings!.description).toMatch(/of the tenant \(GET \/recordings\)/);
    expect(tools.list_recordings_with_insights!.description).toMatch(/of the tenant/);
    expect(tools.list_user_recordings!.description).toMatch(/of one user/);
    expect(tools.list_user_recordings_with_insights!.description).toMatch(/of one user/);
    expect(upnText(tools.list_user_recordings!)).toMatch(/^User principal name/);
    for (const spec of TOOLS) expect(tools[spec.name]!.description).not.toMatch(/gateway/i);
  });

  // Local mode must stay byte-identical: the exact summaries and the `upn` schema are pinned.
  it("local mode keeps its exact summaries and upn schema", async () => {
    const tools = await listed(deps(fakeApi()));
    const summaries = {
      list_recordings: "Lists meeting recordings of the tenant (GET /recordings). Requires",
      list_user_recordings:
        "Lists the meeting recordings of one user (GET /recordings/user/{upn}). Requires",
      list_recordings_with_insights:
        "Lists meeting recordings of the tenant together with their insights " +
        "(GET /recordings/insights). Requires",
      list_user_recordings_with_insights:
        "Lists the meeting recordings of one user together with their insights " +
        "(GET /recordings/insights/user/{upn}). Requires",
    };
    expect(Object.keys(summaries).sort()).toEqual(TOOLS.map((spec) => spec.name).sort());
    for (const [name, summary] of Object.entries(summaries)) {
      const text = tools[name]!.description!;
      expect(text.slice(0, text.indexOf(" scopes: ")), name).toBe(summary);
    }
    for (const spec of TOOLS.filter((t) => t.user)) {
      const { upn } = (tools[spec.name]!.inputSchema as { properties: Record<string, unknown> })
        .properties;
      expect(upn, spec.name).toEqual({
        type: "string",
        minLength: 1,
        description: "User principal name (e.g. user@example.com)",
      });
    }
  });

  it("gateway mode describes only the caller's own recordings, without naming the caller", async () => {
    const tools = await listed(gatewayDeps({}));
    for (const spec of TOOLS) {
      const tool = tools[spec.name]!;
      expect(tool.description, spec.name).toMatch(/^Lists your (own )?meeting recordings/);
      expect(tool.description, spec.name).not.toMatch(TENANT_WIDE);
      // The tool list is the same for every caller (and for unsigned discovery).
      expect(JSON.stringify(tool), spec.name).not.toContain(GATEWAY_CALLER);
      for (const scope of spec.scopes) expect(tool.description).toContain(scope);
      expect(tool.description).toMatch(/pages of 50/);
      if (spec.user) {
        expect(tool.description).toMatch(/`upn` must be your own email/);
        expect(tool.description).toMatch(/NOT_PERMITTED/);
        expect(upnText(tool)).toMatch(/^Your own email/);
        expect(tool.inputSchema).toMatchObject({ required: ["upn"] });
      }
    }
    expect(tools.list_recordings!.description).toMatch(/own or attended/);
    expect(tools.list_recordings!.description).toMatch(/never the whole tenant/);
    expect(tools.list_recordings_with_insights!.description).toMatch(/owned or attended/);
  });

  it("a gateway admin keeps the local wording", async () => {
    const local = await listed(deps(fakeApi()));
    const admin = await listed({
      ...deps(fakeApi()),
      config: gatewayConfig({ MeetingInsights_GATEWAY_ADMIN_EMAILS: GATEWAY_ADMIN }),
      access: { mode: "gateway-admin", caller: GATEWAY_ADMIN },
    });
    for (const spec of TOOLS) expect(admin[spec.name]).toEqual(local[spec.name]);
  });
});

describe.each(TOOLS)("$name", (spec) => {
  it("calls the right client method and returns the page as JSON", async () => {
    const api = fakeApi();
    const filters = {
      from: "2026-06-01T00:00:00Z",
      to: "2026-06-30T23:59:59+02:00",
      ownersUpns: ["a@example.com", "b@example.com"],
      participants: ["c@example.com"],
      sharedExternalOnly: false,
      sharedWithOrgOnly: true,
      includeFailed: true,
      meetingStatus: "ready",
      systemMeetingId: "sys-1",
      withContent: true,
      limit: 5,
      page: 2,
      sortBy: "subject",
      sortDirection: -1,
    };
    const result = await call(api, spec.name, { ...baseArgs(spec.user), ...filters });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(resultText(result))).toEqual(LIST_PAGE);

    for (const other of TOOLS) {
      expect(api[other.method]).toHaveBeenCalledTimes(other.method === spec.method ? 1 : 0);
    }
    const expected = spec.user ? ["user.one@example.com", filters] : [filters];
    expect(api[spec.method]).toHaveBeenCalledWith(...expected);
  });

  it("passes no filters it was not given", async () => {
    const api = fakeApi();
    await call(api, spec.name, baseArgs(spec.user));
    const expected = spec.user ? ["user.one@example.com", {}] : [{}];
    expect(api[spec.method]).toHaveBeenCalledWith(...expected);
  });

  it.each([
    ["limit: 0", { limit: 0 }],
    ["limit: 1.5", { limit: 1.5 }],
    ["limit: 51 (live API maximum is 50)", { limit: 51 }],
    ["limit: 100", { limit: 100 }],
    ["page: -1", { page: -1 }],
    ["bad meetingStatus", { meetingStatus: "done" }],
    ["bad sortBy", { sortBy: "endTime" }],
    ["bad sortDirection", { sortDirection: 0 }],
    ["date without offset", { from: "2026-06-01T00:00:00" }],
    ["not a date", { to: "yesterday" }],
    ["maxItems: 0", { maxItems: 0 }],
    ["maxItems: 1001", { maxItems: 1001 }],
  ])("rejects %s without calling the API", async (_label, bad) => {
    const api = fakeApi();
    const result = await call(api, spec.name, { ...baseArgs(spec.user), ...bad });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/invalid/i);
    expect(api[spec.method]).not.toHaveBeenCalled();
  });

  it("accepts limit 50, the live API maximum", async () => {
    const api = fakeApi();
    const result = await call(api, spec.name, { ...baseArgs(spec.user), limit: 50 });
    expect(result.isError).toBeFalsy();
    const filters = api[spec.method].mock.calls[0]!.at(-1);
    expect(filters).toEqual({ limit: 50 });
  });

  it("walks pages of 50 from page 0 with allPages and reports truncated", async () => {
    const api = fakeApi();
    api[spec.method].mockImplementation(async (...args: unknown[]) => {
      const filters = args[args.length - 1] as { page: number };
      return page(filters.page, 50, 10);
    });
    const result = await call(api, spec.name, {
      ...baseArgs(spec.user),
      allPages: true,
      maxItems: 120,
      limit: 7,
      sortBy: "startTime",
    });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(resultText(result)) as {
      recordings: Array<{ id: string }>;
      pagesFetched: number;
      truncated: boolean;
    };
    expect(body.recordings).toHaveLength(120);
    expect(body.recordings[0]!.id).toBe("r0");
    expect(body.pagesFetched).toBe(3);
    expect(body.truncated).toBe(true);
    const calls = api[spec.method].mock.calls.map((c) => c[c.length - 1]);
    expect(calls).toEqual([0, 1, 2].map((p) => ({ sortBy: "startTime", limit: 50, page: p })));
    if (spec.user) {
      for (const c of api[spec.method].mock.calls) expect(c[0]).toBe("user.one@example.com");
    }
  });

  it("uses an explicit page as the start page and stops at the last page", async () => {
    const api = fakeApi();
    api[spec.method].mockImplementation(async (...args: unknown[]) => {
      const filters = args[args.length - 1] as { page: number };
      return page(filters.page, filters.page === 3 ? 40 : 100, 4);
    });
    const result = await call(api, spec.name, {
      ...baseArgs(spec.user),
      allPages: true,
      page: 2,
    });
    const body = JSON.parse(resultText(result)) as {
      recordings: unknown[];
      pagesFetched: number;
      truncated: boolean;
    };
    expect(body.recordings).toHaveLength(100);
    expect(body.pagesFetched).toBe(1);
    expect(body.truncated).toBe(true);

    const all = await call(api, spec.name, {
      ...baseArgs(spec.user),
      allPages: true,
      page: 2,
      maxItems: 1000,
    });
    const allBody = JSON.parse(resultText(all)) as typeof body;
    expect(allBody.recordings).toHaveLength(140);
    expect(allBody.pagesFetched).toBe(2);
    expect(allBody.truncated).toBe(false);
  });

  it("maps an API 403 to isError with code, request_id and the needed scopes", async () => {
    const api = fakeApi();
    api[spec.method].mockRejectedValue(
      new MeetingInsightsError({
        code: "INSUFFICIENT_PERMISSIONS",
        status: 403,
        description: "Scope missing",
        requestId: "req-123",
      }),
    );
    const result = await call(api, spec.name, baseArgs(spec.user));
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain("INSUFFICIENT_PERMISSIONS (HTTP 403)");
    expect(text).toContain("request_id: req-123");
    expect(text).toContain(`Required scopes: ${spec.scopes.join(", ")}`);
  });

  it("maps an API error raised mid-walk with allPages", async () => {
    const api = fakeApi();
    api[spec.method]
      .mockResolvedValueOnce(page(0, 100, 3))
      .mockRejectedValueOnce(
        new MeetingInsightsError({ code: "INTERNAL_SERVER_ERROR", status: 500, description: "x" }),
      );
    const result = await call(api, spec.name, {
      ...baseArgs(spec.user),
      allPages: true,
      maxItems: 1000,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("INTERNAL_SERVER_ERROR (HTTP 500)");
  });
});

describe("unknown arguments", () => {
  it.each(TOOLS)("$name rejects the log tools' pageSize instead of dropping it", async (spec) => {
    const api = fakeApi();
    const { client, close } = await connect(deps(api));
    const result = await client.callTool({
      name: spec.name,
      arguments: { ...(spec.user ? { upn: "user@example.com" } : {}), pageSize: 5 },
    });
    await close();
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("pageSize");
    for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled();
  });
});

describe("user list tools: upn", () => {
  it.each(["list_user_recordings", "list_user_recordings_with_insights"])(
    "%s rejects a missing or empty upn",
    async (name) => {
      const api = fakeApi();
      for (const args of [{}, { upn: "" }, { upn: "   " }]) {
        const result = await call(api, name, args);
        expect(result.isError).toBe(true);
      }
      expect(api.listUserRecordings).not.toHaveBeenCalled();
      expect(api.listUserRecordingsWithInsights).not.toHaveBeenCalled();
    },
  );
});

describe("missing config", () => {
  it("returns the config error from every list tool", async () => {
    const { client, close } = await connect({ config: loadConfig({}), logger: memoryLogger() });
    for (const spec of TOOLS) {
      const result = await client.callTool({ name: spec.name, arguments: baseArgs(spec.user) });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/configuration error/i);
    }
    await close();
  });
});

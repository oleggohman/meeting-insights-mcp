import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import type { ActivityLogsPage, AuditLogsPage } from "../../src/api/types.js";
import { loadConfig, type Config } from "../../src/config.js";
import type { MeetingInsightsApi, ServerDeps } from "../../src/server.js";
import { connect, memoryLogger, resultText } from "../helpers.js";

const fixture = <T>(name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as T;

const AUDIT_PAGE = fixture<AuditLogsPage>("audit-logs.json");
const SYSTEM_PAGE = fixture<ActivityLogsPage>("system-activity-logs.json");
const API_PAGE = fixture<ActivityLogsPage>("api-activity-logs.json");

const MONITOR = "extapi/monitor/r";
const FROM = "2026-06-01T00:00:00Z";
/** Fixed clock: 2026-11-28T12:00:00Z. */
const NOW = Date.parse("2026-11-28T12:00:00Z");

function validConfig(): Config {
  const result = loadConfig({
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: "client-secret",
    MeetingInsights_HOST: "api.example.com",
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

function fakeApi() {
  return {
    getAuditLogs: vi.fn(async (..._args: unknown[]): Promise<AuditLogsPage> => AUDIT_PAGE),
    getSystemActivityLogs: vi.fn(
      async (..._args: unknown[]): Promise<ActivityLogsPage> => SYSTEM_PAGE,
    ),
    getApiActivityLogs: vi.fn(async (..._args: unknown[]): Promise<ActivityLogsPage> => API_PAGE),
  };
}
type FakeApi = ReturnType<typeof fakeApi>;

function deps(api: FakeApi): ServerDeps {
  return {
    config: { ok: true, config: validConfig() },
    api: api as unknown as MeetingInsightsApi,
    tokens: { getToken: async () => "token", status: () => ({ hasToken: true }) } as never,
    logger: memoryLogger(),
    now: () => NOW,
  };
}

async function call(api: FakeApi, name: string, args: Record<string, unknown>) {
  const { client, close } = await connect(deps(api));
  const result = await client.callTool({ name, arguments: args });
  await close();
  return result;
}

/** A live audit page (1-based, top-level data) of `count` synthetic entries. */
function auditPage(pageNo: number, count: number, pagesCount: number): AuditLogsPage {
  const isLast = pageNo >= pagesCount;
  return {
    data: Array.from({ length: count }, (_, i) => ({ id: `a${(pageNo - 1) * 100 + i}` })),
    page: pageNo,
    pageSize: 100,
    nextPage: isLast ? null : `https://api.example.com/next?page=${pageNo + 1}`,
    previousPage: null,
    pagesCount,
    totalCount: pagesCount * 100,
  };
}

/** An activity page (1-based) of `count` synthetic entries. */
function activityPage(pageNo: number, count: number, pagesCount: number): ActivityLogsPage {
  const isLast = pageNo >= pagesCount;
  return {
    data: Array.from({ length: count }, (_, i) => ({ id: `l${(pageNo - 1) * 100 + i}` })),
    page: pageNo,
    pageSize: 100,
    nextPage: isLast ? null : `https://api.example.com/next?page=${pageNo + 1}`,
    previousPage: null,
    pagesCount,
    totalCount: pagesCount * 100,
  };
}

const TOOLS = [
  { name: "get_audit_logs", method: "getAuditLogs", fixture: AUDIT_PAGE },
  { name: "get_system_activity_logs", method: "getSystemActivityLogs", fixture: SYSTEM_PAGE },
  { name: "get_api_activity_logs", method: "getApiActivityLogs", fixture: API_PAGE },
] as const;

describe("log tools: listing", () => {
  it("lists the three tools read-only with the monitor scope and the paging rules", async () => {
    const { client, close } = await connect(deps(fakeApi()));
    const { tools } = await client.listTools();
    await close();
    for (const spec of TOOLS) {
      const tool = tools.find((t) => t.name === spec.name);
      expect(tool, spec.name).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      expect(tool!.description).toContain(MONITOR);
      const props = (tool!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(props)).toEqual(
        expect.arrayContaining(["from", "to", "page", "sort", "allPages", "maxItems"]),
      );
    }
    const byName = (n: string) => tools.find((t) => t.name === n)!;
    expect(byName("get_audit_logs").inputSchema.required).toContain("from");
    expect(byName("get_system_activity_logs").inputSchema.required).toContain("from");
    expect(byName("get_api_activity_logs").inputSchema.required ?? []).not.toContain("from");
    expect(byName("get_api_activity_logs").description).toMatch(/7 days/);
    expect(byName("get_audit_logs").description).toMatch(/1-based/);
    expect(byName("get_audit_logs").description).toMatch(/published spec/);
    const auditProps = (byName("get_audit_logs").inputSchema as { properties: object }).properties;
    expect(Object.keys(auditProps)).toContain("pageSize");
    expect(Object.keys(auditProps)).not.toContain("limit");
    expect(byName("get_system_activity_logs").description).toMatch(/1-based/);
    expect(byName("get_api_activity_logs").description).toMatch(/1-based/);
    // Known AuditItem / AuditActivity values are documented, not enforced.
    const audit = byName("get_audit_logs").description!;
    for (const v of ["Login", "SendMail", "Meeting", "Transcript", "AiInsights"]) {
      expect(audit).toContain(v);
    }
  });
});

describe("get_audit_logs", () => {
  it("passes every filter to getAuditLogs and returns the page as JSON", async () => {
    const api = fakeApi();
    const filters = {
      from: FROM,
      to: "2026-06-30T23:59:59+02:00",
      userUpns: ["a@example.com", "b@example.com"],
      item: "Meeting",
      activity: "login",
      description: "exported",
      pageSize: 50,
      page: 1,
      sortDirection: 1,
      sort: "timeStamp",
    };
    const result = await call(api, "get_audit_logs", filters);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(resultText(result))).toEqual(AUDIT_PAGE);
    expect(api.getAuditLogs).toHaveBeenCalledWith(filters);
    expect(api.getSystemActivityLogs).not.toHaveBeenCalled();
    expect(api.getApiActivityLogs).not.toHaveBeenCalled();
  });

  it("accepts free strings for item, activity and sort", async () => {
    const api = fakeApi();
    const args = { from: FROM, item: "SomethingNew", activity: "whatever", sort: "anyField" };
    const result = await call(api, "get_audit_logs", args);
    expect(result.isError).toBeFalsy();
    expect(api.getAuditLogs).toHaveBeenCalledWith(args);
  });

  it("sends only the filters it was given", async () => {
    const api = fakeApi();
    await call(api, "get_audit_logs", { from: FROM });
    expect(api.getAuditLogs).toHaveBeenCalledWith({ from: FROM });
  });

  it("rejects the spec's limit parameter (the live API ignores it; pageSize is the one)", async () => {
    const api = fakeApi();
    const result = await call(api, "get_audit_logs", { from: FROM, limit: 5 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("limit");
    expect(api.getAuditLogs).not.toHaveBeenCalled();
  });

  it.each([
    ["missing from", {}],
    ["pageSize: 0", { from: FROM, pageSize: 0 }],
    ["pageSize: 101", { from: FROM, pageSize: 101 }],
    ["pageSize: 1.5", { from: FROM, pageSize: 1.5 }],
    ["page: 0 (pages are 1-based)", { from: FROM, page: 0 }],
    ["sortDirection: 0", { from: FROM, sortDirection: 0 }],
    ["date without offset", { from: "2026-06-01T00:00:00" }],
    ["not a date", { from: FROM, to: "yesterday" }],
    ["empty upn", { from: FROM, userUpns: [""] }],
    ["maxItems: 0", { from: FROM, maxItems: 0 }],
    ["maxItems: 1001", { from: FROM, maxItems: 1001 }],
  ])("rejects %s without calling the API", async (_label, bad) => {
    const api = fakeApi();
    const result = await call(api, "get_audit_logs", bad);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/invalid/i);
    expect(api.getAuditLogs).not.toHaveBeenCalled();
  });

  it("walks 1-based pages of 100 with allPages (pageSize replaced), reports truncated", async () => {
    const api = fakeApi();
    api.getAuditLogs.mockImplementation(async (...args: unknown[]) => {
      const { page } = args[0] as { page: number };
      return auditPage(page, 100, 5);
    });
    const result = await call(api, "get_audit_logs", {
      from: FROM,
      allPages: true,
      maxItems: 250,
      pageSize: 7,
    });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(resultText(result)) as {
      data: Array<{ id: string }>;
      count: number;
      startPage: number;
      pagesFetched: number;
      truncated: boolean;
    };
    expect(body.data).toHaveLength(250);
    expect(body.data[0]!.id).toBe("a0");
    expect(body).toMatchObject({ count: 250, startPage: 1, pagesFetched: 3, truncated: true });
    const calls = api.getAuditLogs.mock.calls.map((c) => c[0]);
    expect(calls).toEqual([1, 2, 3].map((page) => ({ from: FROM, pageSize: 100, page })));
  });

  it("uses an explicit page as the start page", async () => {
    const api = fakeApi();
    api.getAuditLogs.mockImplementation(async (...args: unknown[]) => {
      const { page } = args[0] as { page: number };
      return auditPage(page, page === 3 ? 40 : 100, 3);
    });
    const result = await call(api, "get_audit_logs", {
      from: FROM,
      allPages: true,
      page: 2,
      maxItems: 1000,
    });
    const body = JSON.parse(resultText(result)) as { count: number; startPage: number };
    expect(body).toMatchObject({ count: 140, startPage: 2, pagesFetched: 2, truncated: false });
  });
});

describe.each([
  { name: "get_system_activity_logs", method: "getSystemActivityLogs", base: { from: FROM } },
  { name: "get_api_activity_logs", method: "getApiActivityLogs", base: { from: FROM } },
] as const)("$name: activity log paging", (spec) => {
  it.each([
    ["pageSize: 0", { pageSize: 0 }],
    ["pageSize: 101", { pageSize: 101 }],
    ["pageSize: 1.5", { pageSize: 1.5 }],
    ["page: 0", { page: 0 }],
    ["maxItems: 1001", { maxItems: 1001 }],
    ["date without offset", { to: "2026-06-30T00:00:00" }],
  ])("rejects %s without calling the API", async (_label, bad) => {
    const api = fakeApi();
    const result = await call(api, spec.name, { ...spec.base, ...bad });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/invalid/i);
    expect(api[spec.method]).not.toHaveBeenCalled();
  });

  it("accepts pageSize 1 and 100 and page 1", async () => {
    const api = fakeApi();
    for (const pageSize of [1, 100]) {
      const result = await call(api, spec.name, { ...spec.base, pageSize, page: 1 });
      expect(result.isError).toBeFalsy();
    }
    expect(api[spec.method]).toHaveBeenCalledTimes(2);
  });

  it("walks 1-based pages of 100 with allPages (pageSize replaced)", async () => {
    const api = fakeApi();
    api[spec.method].mockImplementation(async (...args: unknown[]) => {
      const { page } = args[0] as { page: number };
      return activityPage(page, page === 3 ? 30 : 100, 3);
    });
    const result = await call(api, spec.name, {
      ...spec.base,
      allPages: true,
      pageSize: 5,
      maxItems: 1000,
      sort: "logType",
    });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(resultText(result)) as {
      data: Array<{ id: string }>;
      count: number;
      startPage: number;
      pagesFetched: number;
      truncated: boolean;
    };
    expect(body.data).toHaveLength(230);
    expect(body.data[0]!.id).toBe("l0");
    expect(body).toMatchObject({ count: 230, startPage: 1, pagesFetched: 3, truncated: false });
    const calls = api[spec.method].mock.calls.map((c) => c[0]);
    expect(calls).toEqual(
      [1, 2, 3].map((page) => ({ from: FROM, sort: "logType", pageSize: 100, page })),
    );
  });

  it("uses an explicit page as the start page and stops at maxItems", async () => {
    const api = fakeApi();
    api[spec.method].mockImplementation(async (...args: unknown[]) => {
      const { page } = args[0] as { page: number };
      return activityPage(page, 100, 10);
    });
    const result = await call(api, spec.name, { ...spec.base, allPages: true, page: 4 });
    const body = JSON.parse(resultText(result)) as { count: number };
    expect(body).toMatchObject({ count: 100, startPage: 4, pagesFetched: 1, truncated: true });
    expect(api[spec.method].mock.calls.map((c) => (c[0] as { page: number }).page)).toEqual([4]);
  });
});

describe("get_system_activity_logs", () => {
  it("passes every filter and returns the page as JSON", async () => {
    const api = fakeApi();
    const filters = {
      from: FROM,
      to: "2026-06-30T23:59:59Z",
      logType: "AlarmClear",
      activityType: "SmartSearchIndex",
      page: 2,
      pageSize: 50,
      sort: "activityDateTime desc",
    };
    const result = await call(api, "get_system_activity_logs", filters);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(resultText(result))).toEqual(SYSTEM_PAGE);
    expect(api.getSystemActivityLogs).toHaveBeenCalledWith(filters);
  });

  it.each([
    ["missing from", {}],
    ["lowercase logType", { from: FROM, logType: "info" }],
    ["unknown logType", { from: FROM, logType: "Critical" }],
    ["unknown activityType", { from: FROM, activityType: "Billing" }],
  ])("rejects %s", async (_label, bad) => {
    const api = fakeApi();
    const result = await call(api, "get_system_activity_logs", bad);
    expect(result.isError).toBe(true);
    expect(api.getSystemActivityLogs).not.toHaveBeenCalled();
  });
});

describe("get_api_activity_logs", () => {
  it("defaults from to now minus 7 days (ISO 8601 with Z) when omitted", async () => {
    const api = fakeApi();
    const result = await call(api, "get_api_activity_logs", {});
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(resultText(result))).toEqual(API_PAGE);
    expect(api.getApiActivityLogs).toHaveBeenCalledWith({ from: "2026-11-21T12:00:00.000Z" });
  });

  it("defaults from to 7 days before an explicit to", async () => {
    const api = fakeApi();
    await call(api, "get_api_activity_logs", { to: "2026-10-01T00:00:00+02:00" });
    expect(api.getApiActivityLogs).toHaveBeenCalledWith({
      from: "2026-09-23T22:00:00.000Z",
      to: "2026-10-01T00:00:00+02:00",
    });
  });

  it("describes the default window relative to `to`", async () => {
    const { client, close } = await connect(deps(fakeApi()));
    const { tools } = await client.listTools();
    await close();
    const tool = tools.find((t) => t.name === "get_api_activity_logs")!;
    expect(tool.description).toMatch(/`to` \(or now\) minus 7 days/);
  });

  it.each(["get_audit_logs", "get_system_activity_logs", "get_api_activity_logs"])(
    "%s rejects an unknown argument such as the recordings `limit`",
    async (name) => {
      const api = fakeApi();
      const result = await call(api, name, { from: FROM, limit: 5 });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("limit");
      for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled();
    },
  );

  it("keeps an explicit from and passes every filter", async () => {
    const api = fakeApi();
    const filters = {
      from: FROM,
      to: "2026-06-30T23:59:59-05:00",
      action: "post",
      page: 3,
      pageSize: 20,
      sort: "responseTime desc",
    };
    await call(api, "get_api_activity_logs", filters);
    expect(api.getApiActivityLogs).toHaveBeenCalledWith(filters);
  });

  it("uses the default from on every page of an allPages walk", async () => {
    const api = fakeApi();
    api.getApiActivityLogs.mockImplementation(async (...args: unknown[]) => {
      const { page } = args[0] as { page: number };
      return activityPage(page, 100, 2);
    });
    await call(api, "get_api_activity_logs", { allPages: true, maxItems: 1000 });
    const calls = api.getApiActivityLogs.mock.calls.map((c) => c[0]);
    expect(calls).toEqual(
      [1, 2].map((page) => ({ from: "2026-11-21T12:00:00.000Z", pageSize: 100, page })),
    );
  });

  it.each(["get", "post", "put", "delete", "patch", "head", "options", "connect", "trace"])(
    "accepts action %s",
    async (action) => {
      const api = fakeApi();
      const result = await call(api, "get_api_activity_logs", { action });
      expect(result.isError).toBeFalsy();
    },
  );

  it.each(["Get", "GET", "fetch"])("rejects action %s", async (action) => {
    const api = fakeApi();
    const result = await call(api, "get_api_activity_logs", { action });
    expect(result.isError).toBe(true);
    expect(api.getApiActivityLogs).not.toHaveBeenCalled();
  });
});

describe.each(TOOLS)("$name: error mapping", (spec) => {
  const args = { from: FROM };

  it("maps an API 403 to isError with code, request_id and the monitor scope", async () => {
    const api = fakeApi();
    api[spec.method].mockRejectedValue(
      new MeetingInsightsError({
        code: "INSUFFICIENT_PERMISSIONS",
        status: 403,
        description: "Scope missing",
        requestId: "req-123",
      }),
    );
    const result = await call(api, spec.name, args);
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain("INSUFFICIENT_PERMISSIONS (HTTP 403)");
    expect(text).toContain("request_id: req-123");
    expect(text).toContain(`Required scopes: ${MONITOR}`);
  });

  it("maps a 400 INVALID_REQUEST", async () => {
    const api = fakeApi();
    api[spec.method].mockRejectedValue(
      new MeetingInsightsError({ code: "INVALID_REQUEST", status: 400, description: "bad from" }),
    );
    const result = await call(api, spec.name, args);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("INVALID_REQUEST (HTTP 400)");
  });

  it("maps an error raised mid-walk with allPages", async () => {
    const api = fakeApi();
    const first = spec.method === "getAuditLogs" ? auditPage(1, 100, 3) : activityPage(1, 100, 3);
    (api[spec.method] as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(
        new MeetingInsightsError({ code: "INTERNAL_SERVER_ERROR", status: 500, description: "x" }),
      );
    const result = await call(api, spec.name, { ...args, allPages: true, maxItems: 1000 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("INTERNAL_SERVER_ERROR (HTTP 500)");
  });
});

describe("missing config", () => {
  it("returns the config error from every log tool", async () => {
    const { client, close } = await connect({ config: loadConfig({}), logger: memoryLogger() });
    for (const spec of TOOLS) {
      const result = await client.callTool({ name: spec.name, arguments: { from: FROM } });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/configuration error/i);
    }
    await close();
  });
});

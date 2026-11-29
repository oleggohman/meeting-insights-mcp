import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { createHttp } from "../../src/api/http.js";
import {
  createLogsApi,
  type ApiActivityLogFilters,
  type AuditLogFilters,
  type SystemActivityLogFilters,
} from "../../src/api/logs.js";
import { createRecordingsApi } from "../../src/api/recordings.js";

const BASE = "https://api.example.com/api/integration/v1";
const FROM = "2026-06-01T00:00:00Z";
const FROM_ENCODED = "2026-06-01T00%3A00%3A00Z";

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
}

function setup(body: string, status = 200) {
  const fetch = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(body, { status, headers: { "content-type": "application/json" } }),
  );
  const http = createHttp({
    config: { host: "api.example.com", timeoutMs: 5000 },
    tokens: { getToken: async () => "tok-1", invalidate: () => {} },
    fetch: fetch as unknown as typeof globalThis.fetch,
  });
  const api = createLogsApi(http);
  const call = (index = 0) => {
    const [url, init] = fetch.mock.calls[index]!;
    return { url: String(url), accept: new Headers(init!.headers).get("accept") };
  };
  return { api, http, fetch, call };
}

describe("getAuditLogs", () => {
  it("calls /auditLogs with only from when no other filter is given", async () => {
    const { api, call } = setup(fixture("audit-logs.json"));
    await api.getAuditLogs({ from: FROM });
    expect(call().url).toBe(`${BASE}/auditLogs?from=${FROM_ENCODED}`);
    expect(call().accept).toBe("application/json");
  });

  it("maps every filter to its spec query parameter", async () => {
    const { api, call } = setup(fixture("audit-logs.json"));
    const filters: AuditLogFilters = {
      from: FROM,
      to: "2026-06-30T23:59:59+02:00",
      userUpns: ["a@example.com", "b+tag@example.com"],
      item: "Meeting Page",
      activity: "Login",
      description: "exported",
      pageSize: 50,
      page: 1,
      sortDirection: -1,
      sort: "timeStamp",
    };
    await api.getAuditLogs(filters);
    expect(call().url).toBe(
      `${BASE}/auditLogs?from=${FROM_ENCODED}&to=2026-06-30T23%3A59%3A59%2B02%3A00` +
        "&userUpns=a%40example.com&userUpns=b%2Btag%40example.com" +
        "&item=Meeting+Page&activity=Login&description=exported" +
        "&pageSize=50&page=1&sortDirection=-1&sort=timeStamp",
    );
  });

  it("skips undefined filters and does not mutate the filter object", async () => {
    const { api, call } = setup(fixture("audit-logs.json"));
    const filters: AuditLogFilters = { from: FROM, userUpns: undefined, pageSize: 5 };
    const copy = { ...filters };
    await api.getAuditLogs(filters);
    expect(call().url).toBe(`${BASE}/auditLogs?from=${FROM_ENCODED}&pageSize=5`);
    expect(filters).toEqual(copy);
  });

  it("returns the live top-level data and page metadata with untyped fields passed through", async () => {
    const { api } = setup(fixture("audit-logs.json"));
    const page = await api.getAuditLogs({ from: FROM });
    expect(page.page).toBe(1);
    expect(page.pagesCount).toBe(92);
    expect(page.data?.[0]?.activity).toBe("Login");
    expect(page.data?.[0]?.["user"]).toEqual({
      upn: "qa.user@example.com",
      displayName: "QA User",
    });
  });
});

describe("getSystemActivityLogs", () => {
  it("calls /systemActivityLogs with only from when no other filter is given", async () => {
    const { api, call } = setup(fixture("system-activity-logs.json"));
    await api.getSystemActivityLogs({ from: FROM });
    expect(call().url).toBe(`${BASE}/systemActivityLogs?from=${FROM_ENCODED}`);
  });

  it("maps every filter to its spec query parameter", async () => {
    const { api, call } = setup(fixture("system-activity-logs.json"));
    const filters: SystemActivityLogFilters = {
      from: FROM,
      to: "2026-06-02T00:00:00Z",
      logType: "Error",
      activityType: "AadSync",
      page: 2,
      pageSize: 100,
      sort: "activityDateTime desc",
    };
    await api.getSystemActivityLogs(filters);
    expect(call().url).toBe(
      `${BASE}/systemActivityLogs?from=${FROM_ENCODED}&to=2026-06-02T00%3A00%3A00Z` +
        "&logType=Error&activityType=AadSync&page=2&pageSize=100&sort=activityDateTime+desc",
    );
  });

  it("returns top-level data and page fields", async () => {
    const { api } = setup(fixture("system-activity-logs.json"));
    const page = await api.getSystemActivityLogs({ from: FROM });
    expect(page.page).toBe(1);
    expect(page.pageSize).toBe(10);
    expect(page.pagesCount).toBe(32);
    expect(page.totalCount).toBe(319);
    expect(page.nextPage).toMatch(/^https:\/\/api\.example\.com\//);
    expect(page.data?.[0]?.["systemActivityType"]).toBe("License");
  });
});

describe("getApiActivityLogs", () => {
  it("calls /apiActivityLogs with no query when no filters are given", async () => {
    const { api, call } = setup(fixture("api-activity-logs.json"));
    await api.getApiActivityLogs();
    expect(call().url).toBe(`${BASE}/apiActivityLogs`);
  });

  it("maps every filter to its spec query parameter", async () => {
    const { api, call } = setup(fixture("api-activity-logs.json"));
    const filters: ApiActivityLogFilters = {
      from: FROM,
      to: "2026-06-02T00:00:00Z",
      action: "get",
      page: 3,
      pageSize: 50,
      sort: "responseTime",
    };
    await api.getApiActivityLogs(filters);
    expect(call().url).toBe(
      `${BASE}/apiActivityLogs?from=${FROM_ENCODED}&to=2026-06-02T00%3A00%3A00Z` +
        "&action=get&page=3&pageSize=50&sort=responseTime",
    );
  });

  it("returns top-level data and page fields", async () => {
    const { api } = setup(fixture("api-activity-logs.json"));
    const page = await api.getApiActivityLogs();
    expect(page.page).toBe(1);
    expect(page.pagesCount).toBe(301);
    expect(page.totalCount).toBe(30075);
    expect(page.data?.[0]?.["request"]).toBe("GET /api/integration/v1/recordings");
  });
});

describe("from handling", () => {
  it("passes from through exactly as given (no default, no normalization)", async () => {
    const { api, call } = setup(fixture("api-activity-logs.json"));
    await api.getApiActivityLogs({ from: "2026-06-01" });
    await api.getAuditLogs({ from: "2026-06-01T00:00:00.000+05:30" });
    await api.getSystemActivityLogs({ from: "2026-06-01T00:00Z" });
    expect(call(0).url).toBe(`${BASE}/apiActivityLogs?from=2026-06-01`);
    expect(call(1).url).toBe(`${BASE}/auditLogs?from=2026-06-01T00%3A00%3A00.000%2B05%3A30`);
    expect(call(2).url).toBe(`${BASE}/systemActivityLogs?from=2026-06-01T00%3A00Z`);
  });

  it("adds no from when apiActivityLogs is called without one", async () => {
    const { api, call } = setup(fixture("api-activity-logs.json"));
    await api.getApiActivityLogs({ pageSize: 10 });
    expect(call().url).toBe(`${BASE}/apiActivityLogs?pageSize=10`);
  });
});

describe("logs api", () => {
  it("surfaces API errors as MeetingInsightsError", async () => {
    const body = JSON.stringify({
      code: "INSUFFICIENT_PERMISSIONS",
      description: "missing scope",
    });
    const { api } = setup(body, 403);
    const error = await api.getAuditLogs({ from: FROM }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeetingInsightsError);
    expect((error as MeetingInsightsError).status).toBe(403);
  });

  it("composes with the recordings api into one client", async () => {
    const { http, call } = setup(fixture("api-activity-logs.json"));
    const client = { ...createRecordingsApi(http), ...createLogsApi(http) };
    expect(typeof client.listRecordings).toBe("function");
    await client.getApiActivityLogs();
    expect(call().url).toBe(`${BASE}/apiActivityLogs`);
  });
});

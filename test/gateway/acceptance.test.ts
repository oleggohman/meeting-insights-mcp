// Gateway acceptance: the design's anti-goals end to end through the MCP tool layer, the scoped
// API and the real HTTP client, with only fetch mocked. Every by-id path returns the same
// "not found" for a foreign and a missing recording, lists never carry a foreign recording, and
// log tools never reach the wire.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttp } from "../../src/api/http.js";
import { createLogsApi } from "../../src/api/logs.js";
import { createRecordingsApi } from "../../src/api/recordings.js";
import { TokenManager } from "../../src/auth/token-manager.js";
import { buildDiscoveryDeps } from "../../src/gateway/http.js";
import { RESOURCE_BASE } from "../../src/resources.js";
import { connect, GATEWAY_CALLER, gatewayConfig, gatewayDeps, memoryLogger } from "../helpers.js";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const BASE = "/api/integration/v1";
const OTHER = "someone.else@example.com";

function person(email: string) {
  return { userId: "00000000-0000-0000-0000-000000000000", displayName: "Someone", email };
}

// rec-own: the caller owns it; rec-att: the caller only attended; rec-foreign: neither.
const STORE: Record<string, object> = {
  "rec-own": { id: "rec-own", subject: "Own", meetingOwner: person(GATEWAY_CALLER) },
  "rec-att": {
    id: "rec-att",
    subject: "Attended",
    meetingOwner: person(OTHER),
    participants: [person(OTHER), person("User.One@Example.com")],
  },
  "rec-foreign": {
    id: "rec-foreign",
    subject: "Foreign secret meeting",
    meetingOwner: person(OTHER),
    participants: [person("third.person@example.com")],
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function notFound(): Response {
  return json(
    {
      error: {
        code: "RESOURCE_NOT_FOUND",
        description: "Recording was not found",
        request_id: "req-wire-404",
        timestamp: "2026-06-15T12:00:00Z",
      },
    },
    404,
  );
}

function withInsights(rec: object & { id?: string }) {
  return {
    ...rec,
    systemSummaries: [{ id: `sum_${rec.id}`, summaryType: "Bullets", contents: "Summary" }],
    systemTemplates: [{ id: `tpl_${rec.id}`, templateId: "tpl-library-1" }],
  };
}

/** Fake Meeting Insights host over STORE; the user list endpoints leak a foreign row on purpose. */
function fakeFetch() {
  const paths: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === "iam.example.com") return json({ access_token: "tok", expires_in: 900 });
    const path = decodeURIComponent(url.pathname.slice(BASE.length));
    paths.push(`${path}${url.search}`);
    const list = path.match(/^\/recordings(\/insights)?(\/user\/[^/]+)?$/);
    if (list) {
      const page = Number(url.searchParams.get("page") ?? "0");
      // Two pages; each carries one of the caller's rows and the foreign row.
      const rows = page === 0 ? ["rec-own", "rec-foreign"] : ["rec-att", "rec-foreign"];
      const recordings = rows.map((id) => (list[1] ? withInsights(STORE[id]!) : STORE[id]!));
      return json({
        pageRecord: {
          page,
          pageSize: 50,
          pagesCount: 2,
          totalCount: 4,
          nextPage: page === 0 ? "https://api.example.com/next" : null,
        },
        recordings,
      });
    }
    const byId = path.match(/^\/recordings\/([^/]+)(\/.*)?$/);
    const rec = byId ? STORE[byId[1]!] : undefined;
    if (!byId || !rec) return notFound();
    const rest = byId[2] ?? "";
    if (rest === "") return json(rec);
    if (rest === "/insights") return json(withInsights(rec));
    if (rest === "/transcript") {
      return new Response("WEBVTT\n\n00:00.000 --> 00:01.000\n<v A>Hi\n", {
        status: 200,
        headers: { "content-type": "text/vtt" },
      });
    }
    if (rest.startsWith("/insights/"))
      return json({ content: "Insight", contentType: "text/plain" });
    if (rest.startsWith("/templates/"))
      return json({ content: "<p>T</p>", contentType: "text/html" });
    return notFound();
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, paths };
}

/** Gateway deps over the real HTTP client (fetch mocked), scoped to the caller. */
function deps() {
  const wire = fakeFetch();
  const config = gatewayConfig();
  if (!config.ok) throw new Error("expected a valid config");
  const logger = memoryLogger();
  const now = () => NOW;
  const tokens = new TokenManager({ config: config.config, logger, fetch: wire.fetch, now });
  const http = createHttp({ config: config.config, tokens, logger, fetch: wire.fetch, now });
  const underlying = { ...createRecordingsApi(http), ...createLogsApi(http) };
  return { wire, deps: { ...gatewayDeps(underlying, { logger, now }), tokens } };
}

type Session = Awaited<ReturnType<typeof connect>>;
let session: Session | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

async function open() {
  const { wire, deps: d } = deps();
  session = await connect(d);
  return { wire, client: session.client };
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const { wire, client } = await open();
  const result = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  await session!.close();
  session = undefined;
  return { result, paths: wire.paths };
}

const BY_ID_TOOLS: Array<[string, (id: string) => Record<string, unknown>, string]> = [
  ["get_recording", (id) => ({ id }), ""],
  ["get_recording_insights", (id) => ({ id }), "/insights"],
  ["get_insight_content", (id) => ({ id, insightId: `sum_${id}` }), "/insights/"],
  ["get_template_content", (id) => ({ id, templateId: `tpl_${id}` }), "/templates/"],
  ["get_transcript", (id) => ({ id }), "/transcript"],
];

describe("gateway acceptance: another user's recording is indistinguishable from a missing one", () => {
  it.each(BY_ID_TOOLS)(
    "%s: foreign and missing give the identical tool error",
    async (tool, args) => {
      const foreign = await call(tool, args("rec-foreign"));
      const missing = await call(tool, args("rec-missing"));

      expect(foreign.result.isError).toBe(true);
      expect(missing.result.isError).toBe(true);
      expect(foreign.result).toEqual(missing.result);
      const text = foreign.result.content[0]!.text;
      expect(text).toBe("RESOURCE_NOT_FOUND (HTTP 404): not found");
      expect(text).not.toContain("req-wire-404");
      expect(text).not.toContain("Foreign");
      // Only the access lookup went out; the by-id content endpoint was never called.
      expect(foreign.paths).toEqual(["/recordings/rec-foreign"]);
      expect(missing.paths).toEqual(["/recordings/rec-missing"]);
    },
  );

  it.each(BY_ID_TOOLS)("%s: owned and attended recordings are served", async (tool, args, tail) => {
    for (const id of ["rec-own", "rec-att"]) {
      const { result, paths } = await call(tool, args(id));
      expect(result.isError).toBeFalsy();
      expect(paths.some((p) => p.startsWith(`/recordings/${id}${tail}`))).toBe(true);
    }
  });

  it("an insight or template id of another recording is not found", async () => {
    const insight = await call("get_insight_content", { id: "rec-own", insightId: "sum_rec-att" });
    const template = await call("get_template_content", {
      id: "rec-own",
      templateId: "tpl_rec-att",
    });
    for (const { result, paths } of [insight, template]) {
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe("RESOURCE_NOT_FOUND (HTTP 404): not found");
      expect(paths.some((p) => /\/(insights|templates)\/.+_rec-att/.test(p))).toBe(false);
    }
  });
});

describe("gateway acceptance: lists never contain a recording the caller neither owns nor attends", () => {
  it.each([
    ["list_recordings", {}, "/recordings/user/"],
    ["list_recordings", { allPages: true }, "/recordings/user/"],
    ["list_recordings_with_insights", {}, "/recordings/insights/user/"],
    ["list_recordings_with_insights", { allPages: true }, "/recordings/insights/user/"],
    ["list_user_recordings", { upn: "USER.ONE@example.com" }, "/recordings/user/"],
    ["list_user_recordings_with_insights", { upn: GATEWAY_CALLER }, "/recordings/insights/user/"],
  ] as const)("%s %j", async (tool, args, prefix) => {
    const { result, paths } = await call(tool, args);
    expect(result.isError).toBeFalsy();
    const text = result.content[0]!.text;
    expect(text).not.toContain("rec-foreign");
    expect(text).not.toContain("Foreign secret meeting");
    expect(text).toContain("rec-own");
    if ("allPages" in args) expect(text).toContain("rec-att");
    // Every list request went to the caller's own user endpoint, never the org-wide one.
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p.startsWith(`${prefix}${GATEWAY_CALLER}`)).toBe(true);
  });

  it.each(["list_user_recordings", "list_user_recordings_with_insights"])(
    "%s for another user is not permitted and makes no call",
    async (tool) => {
      const { result, paths } = await call(tool, { upn: OTHER });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe("NOT_PERMITTED: not permitted in gateway mode");
      expect(paths).toEqual([]);
    },
  );

  // The `upn` argument has no length limit of its own: its check must stay linear.
  it.each(["list_user_recordings", "list_user_recordings_with_insights"])(
    "%s with a huge run of spaces in upn is refused fast and makes no call",
    async (tool) => {
      const started = performance.now();
      const { result, paths } = await call(tool, {
        upn: "a" + " ".repeat(200_000) + "b@example.com",
      });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe("NOT_PERMITTED: not permitted in gateway mode");
      expect(paths).toEqual([]);
    },
  );
});

describe("gateway acceptance: logs are unreachable", () => {
  it.each([
    ["get_audit_logs", { from: "2026-06-01T00:00:00Z" }],
    ["get_system_activity_logs", { from: "2026-06-01T00:00:00Z" }],
    ["get_api_activity_logs", {}],
  ])("%s is absent and a call never reaches the wire", async (tool, args) => {
    const { wire, client } = await open();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain(tool);
    const result = (await client.callTool({ name: tool, arguments: args })) as {
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(wire.paths).toEqual([]);
  });
});

describe("gateway acceptance: the anonymous discovery server reaches no data", () => {
  it("lists the caller's tools; every tool, resource and prompt read fails without a call", async () => {
    const { wire, client: callerClient } = await open();
    const callerTools = (await callerClient.listTools()).tools;
    await session!.close();

    const config = gatewayConfig();
    if (!config.ok || config.mode !== "gateway") throw new Error("expected a gateway config");
    session = await connect(buildDiscoveryDeps({ config, logger: memoryLogger() }));
    const { client } = session;
    const { tools } = await client.listTools();
    expect(tools).toEqual(callerTools);
    expect(tools).toHaveLength(10);

    // Defence in depth: even if a data call got past the HTTP allowlist, nothing is served.
    const ID = "rec-own";
    const ARGS: Record<string, Record<string, unknown>> = {
      list_user_recordings: { upn: GATEWAY_CALLER },
      list_user_recordings_with_insights: { upn: GATEWAY_CALLER },
      get_recording: { id: ID },
      get_recording_insights: { id: ID },
      get_insight_content: { id: ID, insightId: `sum_${ID}` },
      get_template_content: { id: ID, templateId: `tpl_${ID}` },
      get_transcript: { id: ID },
    };
    for (const tool of tools) {
      const result = (await client.callTool({
        name: tool.name,
        arguments: ARGS[tool.name] ?? {},
      })) as { content: Array<{ text: string }>; isError?: boolean };
      const text = result.content.map((c) => c.text).join("\n");
      expect(text).not.toContain("rec-own");
      expect(text).not.toContain(GATEWAY_CALLER);
      if (tool.name !== "check_connection") expect(result.isError, tool.name).toBe(true);
    }
    await expect(client.readResource({ uri: `${RESOURCE_BASE}/${ID}` })).rejects.toThrow(
      /not permitted/i,
    );
    expect(wire.paths).toEqual([]);
  });
});

describe("gateway acceptance: allPages through the list tools", () => {
  // Three pages from the user endpoint; the middle one holds only other users' recordings.
  const PAGES = [["rec-own", "rec-foreign"], ["rec-foreign", "rec-foreign"], ["rec-att"]];

  function pagedApi() {
    const requested: Array<[string, number | undefined]> = [];
    const list = (method: string) => async (_upn: string, filters: { page?: number }) => {
      requested.push([method, filters.page]);
      const page = filters.page ?? 0;
      return {
        pageRecord: {
          page,
          pageSize: 50,
          pagesCount: PAGES.length,
          totalCount: 5,
          nextPage: page + 1 < PAGES.length ? "https://api.example.com/next" : null,
        },
        recordings: (PAGES[page] ?? []).map((id) => STORE[id]!),
      };
    };
    return {
      requested,
      api: {
        listUserRecordings: list("listUserRecordings"),
        listUserRecordingsWithInsights: list("listUserRecordingsWithInsights"),
      },
    };
  }

  it.each([
    ["list_recordings", {}, "listUserRecordings"],
    ["list_user_recordings", { upn: GATEWAY_CALLER }, "listUserRecordings"],
    ["list_recordings_with_insights", {}, "listUserRecordingsWithInsights"],
    [
      "list_user_recordings_with_insights",
      { upn: GATEWAY_CALLER },
      "listUserRecordingsWithInsights",
    ],
  ])("%s walks past a page that holds only foreign recordings", async (tool, args, method) => {
    const { api, requested } = pagedApi();
    session = await connect(gatewayDeps(api));
    const result = (await session.client.callTool({
      name: tool,
      arguments: { ...args, allPages: true },
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as {
      recordings: Array<{ id: string }>;
      count: number;
      pagesFetched: number;
      truncated: boolean;
    };
    expect(body.recordings.map((r) => r.id)).toEqual(["rec-own", "rec-att"]);
    expect(body).toMatchObject({ count: 2, pagesFetched: 3, truncated: false });
    expect(requested).toEqual([
      [method, 0],
      [method, 1],
      [method, 2],
    ]);
    expect(result.content[0]!.text).not.toContain("Foreign");
  });
});

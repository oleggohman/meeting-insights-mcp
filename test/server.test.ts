import { afterEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { MeetingInsightsError } from "../src/api/errors.js";
import { loadConfig } from "../src/config.js";
import {
  createServer,
  SERVER_NAME,
  type MeetingInsightsApi,
  type ServerDeps,
} from "../src/server.js";
import { toolError, toolResult } from "../src/tools/result.js";
import { createAccessCache } from "../src/gateway/access-cache.js";
import { createScopedApi } from "../src/gateway/scoped-api.js";
import {
  connect,
  GATEWAY_ADMIN,
  GATEWAY_CALLER,
  gatewayConfig,
  gatewayDeps,
  memoryLogger,
  resultText,
} from "./helpers.js";

const missingConfig = (): ServerDeps => ({
  config: loadConfig({}),
  logger: memoryLogger(),
});

describe("createServer", () => {
  it("reports the server name and the package.json version (test fallback)", async () => {
    const { client, close } = await connect(missingConfig());
    expect(client.getServerVersion()).toEqual({ name: SERVER_NAME, version: pkg.version });
    expect(SERVER_NAME).toBe("meeting-insights-mcp");
    await close();
  });

  it("lists check_connection with read-only, open-world annotations", async () => {
    const { client, close } = await connect(missingConfig());
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "check_connection");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(tool!.description).toMatch(/extapi\/metadata\/r/);
    await close();
  });

  it("starts with missing config and returns a tool error naming the missing vars", async () => {
    const { client, close } = await connect(missingConfig());
    const result = await client.callTool({ name: "check_connection", arguments: {} });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toMatch(/configuration/i);
    expect(text).toContain("MeetingInsights_CLIENT_ID");
    expect(text).toContain("MeetingInsights_CLIENT_SECRET");
    expect(text).not.toContain("MeetingInsights_HOST");
    expect(result.structuredContent).toBeUndefined();
    await close();
  });

  it("requires an API client and tokens when the config is valid", () => {
    const config = loadConfig({
      MeetingInsights_CLIENT_ID: "id",
      MeetingInsights_CLIENT_SECRET: "secret",
      MeetingInsights_HOST: "api.example.com",
    });
    expect(() => createServer({ config, logger: memoryLogger() })).toThrow(/api.*tokens/i);
  });
});

const LOG_TOOLS = ["get_audit_logs", "get_system_activity_logs", "get_api_activity_logs"];
const GATEWAY_TOOLS = [
  "check_connection",
  "get_insight_content",
  "get_recording",
  "get_recording_insights",
  "get_template_content",
  "get_transcript",
  "list_recordings",
  "list_recordings_with_insights",
  "list_user_recordings",
  "list_user_recordings_with_insights",
];

function validLocalDeps(access?: ServerDeps["access"]): ServerDeps {
  const config = loadConfig({
    MeetingInsights_CLIENT_ID: "id",
    MeetingInsights_CLIENT_SECRET: "secret",
    MeetingInsights_HOST: "api.example.com",
  });
  return {
    config,
    api: {} as MeetingInsightsApi,
    tokens: { getToken: async () => "token", status: () => ({ hasToken: true }) } as never,
    logger: memoryLogger(),
    ...(access ? { access } : {}),
  };
}

describe("createServer modes", () => {
  it("local mode (default and explicit) registers 13 tools and 4 prompts", async () => {
    for (const d of [validLocalDeps(), validLocalDeps({ mode: "local" }), missingConfig()]) {
      const { client, close } = await connect(d);
      const { tools } = await client.listTools();
      const { prompts } = await client.listPrompts();
      await close();
      expect(tools).toHaveLength(13);
      for (const name of LOG_TOOLS) expect(tools.map((t) => t.name)).toContain(name);
      expect(prompts.map((p) => p.name).sort()).toEqual(
        ["action_items", "audit_review", "meetings_digest", "summarize_meeting"].sort(),
      );
    }
  });

  it("gateway mode registers exactly the 10 gateway tools and no audit_review prompt", async () => {
    const { client, close } = await connect(gatewayDeps({}));
    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    await close();
    expect(tools.map((t) => t.name).sort()).toEqual(GATEWAY_TOOLS);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(prompts.map((p) => p.name).sort()).toEqual(
      ["action_items", "meetings_digest", "summarize_meeting"].sort(),
    );
  });

  it("check_connection describes the /auditLogs probe in local mode only", async () => {
    const describeTool = async (deps: ServerDeps) => {
      const { client, close } = await connect(deps);
      const { tools } = await client.listTools();
      await close();
      return tools.find((t) => t.name === "check_connection")!.description!;
    };
    const local = await describeTool(missingConfig());
    expect(local).toContain("GET /auditLogs");

    const gateway = await describeTool(gatewayDeps({}));
    expect(gateway).not.toContain("/auditLogs");
    expect(gateway).toMatch(/extapi\/monitor\/r[^.]*UNTESTED/);
    expect(gateway).toContain("GET /recordings/user/{caller}");
    expect(gateway).toMatch(/caller email/);
  });

  it("gateway mode: calling a log tool is an unknown-tool error and never reaches the API", async () => {
    const getAuditLogs = vi.fn(async () => ({ data: [] }));
    const { client, close } = await connect(gatewayDeps({ getAuditLogs }));
    for (const name of LOG_TOOLS) {
      const result = await client.callTool({ name, arguments: {} }).catch((e: Error) => e);
      const text = result instanceof Error ? result.message : resultText(result);
      expect(text).toMatch(new RegExp(`${name}.*not found`, "i"));
    }
    await close();
    expect(getAuditLogs).not.toHaveBeenCalled();
  });

  it("gateway mode refuses an unscoped API at construction time", () => {
    const base = { ...gatewayDeps({}) };
    expect(() => createServer({ ...base, api: {} as MeetingInsightsApi })).toThrow(/scoped/i);
    // A spread copy of a scoped API loses the brand.
    expect(() => createServer({ ...base, api: { ...base.api! } })).toThrow(/scoped/i);
    expect(() => createServer({ ...base, api: undefined })).toThrow(/scoped/i);
  });

  it("gateway mode refuses an invalid config and a missing caller", () => {
    const base = gatewayDeps({});
    expect(() => createServer({ ...base, config: loadConfig({}) })).toThrow(/gateway/i);
    expect(() => createServer({ ...base, access: { mode: "gateway", caller: " " } })).toThrow(
      /caller/i,
    );
  });

  it("a gateway config never builds the local server, with access omitted or local", () => {
    const withoutAccess = gatewayDeps({});
    delete withoutAccess.access;
    const full = { ...withoutAccess, api: {} as MeetingInsightsApi };
    expect(() => createServer(full)).toThrow(/gateway config/i);
    expect(() => createServer({ ...full, access: { mode: "local" } })).toThrow(/gateway config/i);
    // Even with a scoped API: the local tool set (log tools) must not come up.
    expect(() => createServer(withoutAccess)).toThrow(/gateway config/i);
  });

  it("gateway mode accepts a scoped API built for the caller", () => {
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500 });
    const api = createScopedApi({} as MeetingInsightsApi, GATEWAY_CALLER, { cache });
    expect(() =>
      createServer({
        config: gatewayConfig(),
        api,
        tokens: { getToken: async () => "t", status: () => ({ hasToken: true }) } as never,
        logger: memoryLogger(),
        access: { mode: "gateway", caller: GATEWAY_CALLER },
      }),
    ).not.toThrow();
  });
});

describe("createServer gateway-admin access", () => {
  const adminConfig = () => gatewayConfig({ MeetingInsights_GATEWAY_ADMIN_EMAILS: GATEWAY_ADMIN });
  const tokens = {
    getToken: async () => "token",
    status: () => ({
      hasToken: true,
      expiresAt: "2026-06-15T12:15:00.000Z",
      expiresInSeconds: 900,
    }),
  } as never;
  const adminDeps = (api: object = {}, caller = GATEWAY_ADMIN): ServerDeps => ({
    config: adminConfig(),
    api: api as MeetingInsightsApi,
    tokens,
    logger: memoryLogger(),
    access: { mode: "gateway-admin", caller },
  });

  it("registers the full local set: 13 tools and 4 prompts, with an unscoped API", async () => {
    const { client, close } = await connect(adminDeps());
    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    await close();
    expect(tools).toHaveLength(13);
    for (const name of LOG_TOOLS) expect(tools.map((t) => t.name)).toContain(name);
    expect(prompts.map((p) => p.name).sort()).toEqual(
      ["action_items", "audit_review", "meetings_digest", "summarize_meeting"].sort(),
    );
  });

  it("refuses a caller that is not a configured admin, an invalid config and local config", () => {
    expect(() => createServer(adminDeps({}, "user.one@example.com"))).toThrow(/admin/i);
    expect(() => createServer(adminDeps({}, "Admin@Example.com"))).toThrow(/admin/i);
    expect(() => createServer({ ...adminDeps(), config: gatewayConfig() })).toThrow(/admin/i);
    expect(() => createServer({ ...adminDeps(), config: loadConfig({}) })).toThrow(/gateway/i);
    const local = validLocalDeps();
    expect(() =>
      createServer({ ...local, access: { mode: "gateway-admin", caller: GATEWAY_ADMIN } }),
    ).toThrow(/gateway/i);
  });

  it("plain gateway mode still refuses the unscoped API when admins are configured", () => {
    expect(() =>
      createServer({ ...adminDeps(), access: { mode: "gateway", caller: GATEWAY_ADMIN } }),
    ).toThrow(/scoped/i);
  });

  it("check_connection reports mode gateway-admin and the caller and probes the audit log", async () => {
    const getAuditLogs = vi.fn(async () => ({ data: [] }));
    const api = {
      listRecordings: async () => ({ recordings: [] }),
      listRecordingsWithInsights: async () => ({ recordings: [] }),
      getAuditLogs,
    };
    const { client, close } = await connect(adminDeps(api));
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === "check_connection")!.description!;
    expect(description).toContain("gateway-admin");
    expect(description).toContain("GET /auditLogs");
    const result = await client.callTool({ name: "check_connection", arguments: {} });
    await close();
    const report = JSON.parse(resultText(result)) as {
      mode: string;
      caller: string;
      scopes: Record<string, { status: string; probe: string }>;
    };
    expect(report.mode).toBe("gateway-admin");
    expect(report.caller).toBe(GATEWAY_ADMIN);
    expect(report.scopes["extapi/metadata/r"]).toMatchObject({
      status: "OK",
      probe: "GET /recordings?limit=1",
    });
    expect(report.scopes["extapi/monitor/r"]!.status).toBe("OK");
    expect(getAuditLogs).toHaveBeenCalledOnce();
  });
});

describe("version", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("prefers the build-time __MI_VERSION__ constant when defined", async () => {
    vi.stubGlobal("__MI_VERSION__", "9.8.7");
    vi.resetModules();
    const { VERSION } = await import("../src/version.js");
    expect(VERSION).toBe("9.8.7");
  });

  it("falls back to package.json without the constant", async () => {
    vi.resetModules();
    const { VERSION } = await import("../src/version.js");
    expect(VERSION).toBe(pkg.version);
  });
});

describe("tool result helpers", () => {
  it("toolResult returns one JSON text block and no structuredContent", () => {
    const result = toolResult({ a: 1, b: ["x"] });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(resultText(result))).toEqual({ a: 1, b: ["x"] });
    expect(result).not.toHaveProperty("structuredContent");
    expect(result.isError).toBeUndefined();
  });

  it("toolResult is compact and always carries text", () => {
    expect(resultText(toolResult({ a: 1, b: ["x"] }))).toBe('{"a":1,"b":["x"]}');
    expect(resultText(toolResult(undefined))).toBe("null");
    expect(resultText(toolResult(null))).toBe("null");
  });

  it("toolError marks isError and lists scopes for a 403", () => {
    const error = new MeetingInsightsError({
      code: "INSUFFICIENT_PERMISSIONS",
      status: 403,
      description: "missing scope",
      requestId: "req_1",
    });
    const result = toolError(error, ["extapi/vtt/r"]);
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain("INSUFFICIENT_PERMISSIONS (HTTP 403)");
    expect(text).toContain("request_id: req_1");
    expect(text).toContain("Required scopes: extapi/vtt/r");
  });

  it("toolError renders unexpected errors", () => {
    const result = toolError(new Error("boom"));
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe("Error: boom");
  });
});

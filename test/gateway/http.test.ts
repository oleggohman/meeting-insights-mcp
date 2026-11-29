import { readFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseErrorResponse } from "../../src/api/errors.js";
import type { Recording, RecordingsPage } from "../../src/api/types.js";
import type { ConfigResult } from "../../src/config.js";
import { createAccessCache } from "../../src/gateway/access-cache.js";
import { createCallerVerifier } from "../../src/gateway/auth.js";
import {
  buildRequestDeps,
  GATEWAY_SECRET_HEADER,
  MAX_BODY_BYTES,
  startGatewayServer,
  type GatewayServer,
} from "../../src/gateway/http.js";
import { isScopedApi } from "../../src/gateway/scoped-api.js";
import type { MeetingInsightsApi } from "../../src/server.js";
import { GATEWAY_ADMIN, gatewayConfig, memoryLogger } from "../helpers.js";

const ISSUER = "https://litellm.example.com";
const AUDIENCE = "meeting-insights";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const ALICE_RECORDING = "rec-alice";
const BOB_RECORDING = "rec-bob";

const config = gatewayConfig();
if (!config.ok || config.mode !== "gateway") throw new Error("expected a gateway config");
const SECRET = config.config.gateway.secret;
type GatewayConfigResult = Extract<ConfigResult, { ok: true; mode: "gateway" }>;
/** `config`, narrowed for use inside functions (no admin callers). */
const plainConfig: GatewayConfigResult = config;

/** The same gateway config with GATEWAY_ADMIN (or `admins`) as admin callers. */
function adminConfig(admins = GATEWAY_ADMIN): GatewayConfigResult {
  const result = gatewayConfig({ MeetingInsights_GATEWAY_ADMIN_EMAILS: admins });
  if (!result.ok || result.mode !== "gateway") throw new Error("expected a gateway config");
  return result;
}

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as T;
}
const BASE_RECORDING = fixture<Recording>("recording.json");
const TRANSCRIPT = readFileSync(new URL("../fixtures/transcript.vtt", import.meta.url), "utf8");

function recording(id: string, owner: string): Recording {
  return {
    ...BASE_RECORDING,
    id,
    meetingOwner: {
      userId: "00000000-0000-0000-0000-000000000000",
      displayName: "X",
      email: owner,
    },
    participants: [],
  };
}

interface Call {
  method: string;
  args: unknown[];
}

interface Deferred {
  upn: string;
  release: () => void;
}

/**
 * Fake underlying API. Lists return one recording owned by the requested upn; with `hold`
 * set, list responses wait until the test releases them.
 */
function fakeApi(options: { hold?: boolean } = {}) {
  const calls: Call[] = [];
  const pending: Deferred[] = [];
  const record = (method: string, ...args: unknown[]) => void calls.push({ method, args });
  const list = async (method: string, upn: string, filters: unknown): Promise<RecordingsPage> => {
    record(method, upn, filters);
    if (options.hold) {
      await new Promise<void>((resolve) => pending.push({ upn, release: resolve }));
    }
    return {
      pageRecord: { page: 0, pageSize: 10, pagesCount: 1, totalCount: 1 },
      recordings: [recording(`rec-of-${upn}`, upn)],
    } as RecordingsPage;
  };
  const getRecording = async (id: string) => {
    record("getRecording", id);
    if (id === ALICE_RECORDING) return recording(id, ALICE);
    if (id === BOB_RECORDING) return recording(id, BOB);
    throw parseErrorResponse(404, JSON.stringify({ error: { code: "RESOURCE_NOT_FOUND" } }));
  };
  const refuse = async () => {
    throw new Error("must not be called");
  };
  // The org-wide lists answer with a recording of someone else: only an admin may reach them.
  const orgList = async (method: string, filters: unknown): Promise<RecordingsPage> => {
    record(method, filters);
    return {
      pageRecord: { page: 0, pageSize: 10, pagesCount: 1, totalCount: 1 },
      recordings: [recording(BOB_RECORDING, BOB)],
    } as RecordingsPage;
  };
  const api = {
    listRecordings: (f: unknown) => orgList("listRecordings", f),
    listRecordingsWithInsights: (f: unknown) => orgList("listRecordingsWithInsights", f),
    listUserRecordings: (upn: string, f: unknown) => list("listUserRecordings", upn, f),
    listUserRecordingsWithInsights: (upn: string, f: unknown) =>
      list("listUserRecordingsWithInsights", upn, f),
    getRecording,
    getRecordingWithInsights: refuse,
    getInsightContent: refuse,
    getTemplateContent: refuse,
    getTranscript: async (id: string) => {
      record("getTranscript", id);
      return TRANSCRIPT;
    },
    probeTranscript: refuse,
    getAuditLogs: async (params: unknown) => {
      record("getAuditLogs", params);
      return { data: [{ activity: "login" }], page: 1, pageSize: 1, totalCount: 1 };
    },
    getSystemActivityLogs: refuse,
    getApiActivityLogs: refuse,
  } as unknown as MeetingInsightsApi;
  return { api, calls, pending };
}

const tokens = {
  getToken: async () => "api-token",
  status: () => ({ hasToken: true, expiresAt: "2026-06-15T12:15:00.000Z", expiresInSeconds: 900 }),
};

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "kid-1", alg: "RS256", use: "sig" };
});

async function sign(email: string, exp = Math.floor(Date.now() / 1000) + 300): Promise<string> {
  return new SignJWT({ email, scope: "mcp" })
    .setProtectedHeader({ alg: "RS256", kid: "kid-1" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject("user")
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(privateKey);
}

// Everything the tests start, closed in afterEach.
const servers: Server[] = [];
let gateway: GatewayServer | undefined;

async function startJwks(): Promise<string> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks.json`;
}

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function start(fake = fakeApi(), gatewayConfigResult: GatewayConfigResult = plainConfig) {
  const logger = memoryLogger();
  const verifier = createCallerVerifier({
    jwksUrl: await startJwks(),
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  gateway = await startGatewayServer({
    config: gatewayConfigResult,
    deps: { api: fake.api, tokens },
    verifier,
    logger,
    host: "127.0.0.1",
    port: 0,
  });
  return { base: `http://127.0.0.1:${gateway.port}`, logger, fake };
}

interface PostOptions {
  token?: string;
  secret?: string | string[] | null;
  body?: string;
}

let nextId = 1;
const rpc = (method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params });

const INITIALIZE = () =>
  rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });

const callTool = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });

async function post(base: string, options: PostOptions = {}) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  const secret = options.secret === undefined ? SECRET : options.secret;
  if (Array.isArray(secret)) for (const s of secret) headers.append(GATEWAY_SECRET_HEADER, s);
  else if (secret !== null) headers.set(GATEWAY_SECRET_HEADER, secret);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  return fetch(`${base}/mcp`, { method: "POST", headers, body: options.body ?? INITIALIZE() });
}

async function toolText(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return body.result.content[0]!.text;
}

describe("buildRequestDeps", () => {
  it("binds the scoped API and the access to the same caller", async () => {
    const fake = fakeApi();
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500 });
    const deps = buildRequestDeps({
      config,
      base: { api: fake.api, tokens },
      caller: ALICE,
      cache,
      logger: memoryLogger(),
    });
    expect(deps.access).toEqual({ mode: "gateway", caller: ALICE });
    expect(isScopedApi(deps.api)).toBe(true);
    await deps.api!.listRecordings({});
    expect(fake.calls).toEqual([{ method: "listUserRecordings", args: [ALICE, {}] }]);
  });
});

describe("buildRequestDeps admin callers", () => {
  const build = (caller: string, gatewayConfigResult: GatewayConfigResult) => {
    const fake = fakeApi();
    const logger = memoryLogger();
    const deps = buildRequestDeps({
      config: gatewayConfigResult,
      base: { api: fake.api, tokens },
      caller,
      cache: createAccessCache({ ttlMs: 60_000, maxEntries: 500 }),
      logger,
    });
    return { deps, fake, logger };
  };

  it("an exact admin match gets the unscoped API and gateway-admin access", () => {
    const { deps, fake, logger } = build(GATEWAY_ADMIN, adminConfig());
    expect(deps.access).toEqual({ mode: "gateway-admin", caller: GATEWAY_ADMIN });
    expect(deps.api).toBe(fake.api);
    expect(isScopedApi(deps.api)).toBe(false);
    const info = logger.lines.filter((l) => l.startsWith("info "));
    expect(info).toEqual(["info gateway: admin caller"]);
  });

  it("matches case-insensitively and with surrounding whitespace", () => {
    const { deps } = build(" Admin@Example.COM ", adminConfig());
    expect(deps.access).toEqual({ mode: "gateway-admin", caller: GATEWAY_ADMIN });
  });

  it.each([
    "admin+x@example.com",
    "admin@sub.example.com",
    "admin@example.com.evil.example",
    "admin@ex\u0430mple.com", // Cyrillic a
    "\u0430dmin@example.com",
    "admin@example.co",
    "xadmin@example.com",
  ])("a near miss %j is a normal scoped caller", (caller) => {
    const { deps } = build(caller, adminConfig());
    expect(deps.access).toEqual({ mode: "gateway", caller });
    expect(isScopedApi(deps.api)).toBe(true);
  });

  // Folding these would turn another claim value into the admin (or into another user's scope).
  it.each([
    ["Kelvin sign", "admi\u212A@example.com", "admik@example.com"],
    ["trailing zero width no-break space", "admin@example.com\uFEFF", GATEWAY_ADMIN],
    ["leading no-break space", "\u00A0admin@example.com", GATEWAY_ADMIN],
    ["trailing line separator", "admin@example.com\u2028", GATEWAY_ADMIN],
    ["trailing newline", "admin@example.com\n", GATEWAY_ADMIN],
    ["leading tab", "\tadmin@example.com", GATEWAY_ADMIN],
    ["decomposed (NFD) letter", "a\u0308dmin@example.com", "\u00E4dmin@example.com"],
  ])("a caller with a %s is refused, neither admin nor scoped", (_label, caller, admin) => {
    expect(() => build(caller, adminConfig(admin))).toThrow();
  });

  it("nobody is admin when the admin list is empty", () => {
    const { deps } = build(GATEWAY_ADMIN, plainConfig);
    expect(deps.access).toEqual({ mode: "gateway", caller: GATEWAY_ADMIN });
    expect(isScopedApi(deps.api)).toBe(true);
  });
});

describe("routing", () => {
  it("GET /healthz answers ok without auth", async () => {
    const { base } = await start();
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("GET and DELETE /mcp → 405; unknown path → 404", async () => {
    const { base } = await start();
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(`${base}/mcp`, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      await response.body?.cancel();
    }
    const missing = await fetch(`${base}/other`);
    expect(missing.status).toBe(404);
    await missing.body?.cancel();
    const postHealth = await fetch(`${base}/healthz`, { method: "POST" });
    expect(postHealth.status).toBe(405);
    await postHealth.body?.cancel();
  });
});

describe("authentication", () => {
  it("rejects a missing, wrong or duplicated secret and a missing, invalid or expired token", async () => {
    const { base, fake } = await start();
    const valid = await sign(ALICE);
    const cases: PostOptions[] = [
      { token: valid, secret: null },
      { token: valid, secret: "" },
      { token: valid, secret: "x".repeat(40) },
      { token: valid, secret: [SECRET, SECRET] },
      {},
      { token: "not-a-jwt" },
      { token: await sign(ALICE, Math.floor(Date.now() / 1000) - 3600) },
    ];
    for (const options of cases) {
      const response = await post(base, { ...options, body: callTool("list_recordings") });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({
        jsonrpc: "2.0",
        error: { message: "unauthorized" },
      });
      expect(text).not.toContain(SECRET);
      if (options.token) expect(text).not.toContain(options.token);
    }
    expect(fake.calls).toEqual([]);
  });
});

describe("email claim near misses on the wire", () => {
  it.each([
    ["Kelvin sign", "admi\u212A@example.com", "admik@example.com"],
    ["trailing zero width no-break space", "admin@example.com\uFEFF", GATEWAY_ADMIN],
    ["leading no-break space", "\u00A0admin@example.com", GATEWAY_ADMIN],
    ["trailing line separator", "admin@example.com\u2028", GATEWAY_ADMIN],
    ["trailing newline", "admin@example.com\n", GATEWAY_ADMIN],
    ["leading tab", "\tadmin@example.com", GATEWAY_ADMIN],
  ])("a %s → 401, even for discovery; no API call", async (_label, email, admin) => {
    const { base, fake } = await start(fakeApi(), adminConfig(admin));
    const token = await sign(email);
    for (const body of [callTool("list_recordings"), rpc("tools/list"), INITIALIZE()]) {
      const response = await post(base, { token, body });
      expect(response.status).toBe(401);
      await response.body?.cancel();
    }
    expect(fake.calls).toEqual([]);
  });

  it("surrounding spaces and ASCII case still match the admin", async () => {
    const { base } = await start(fakeApi(), adminConfig());
    const response = await post(base, {
      token: await sign(" Admin@Example.COM "),
      body: rpc("tools/list"),
    });
    const tools = ((await response.json()) as { result: { tools: unknown[] } }).result.tools;
    expect(tools).toHaveLength(13);
  });
});

describe("MCP over HTTP", () => {
  it("initialize, tools/list, and tools/call in a fresh request without initialize", async () => {
    const { base, fake } = await start();
    const token = await sign(ALICE);

    const init = await post(base, { token });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe("meeting-insights-mcp");

    const list = await post(base, { token, body: rpc("tools/list") });
    expect(list.status).toBe(200);
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result
      .tools;
    expect(tools).toHaveLength(10);
    expect(tools.map((t) => t.name)).not.toContain("get_audit_logs");

    const text = await toolText(await post(base, { token, body: callTool("list_recordings") }));
    expect(text).toContain(`rec-of-${ALICE}`);
    expect(fake.calls).toEqual([
      { method: "listUserRecordings", args: [ALICE, expect.any(Object)] },
    ]);
  });

  it("two callers' overlapping requests each see only their own data", async () => {
    const fake = fakeApi({ hold: true });
    const { base } = await start(fake);
    const [aliceToken, bobToken] = await Promise.all([sign(ALICE), sign(BOB)]);
    const aliceResponse = post(base, { token: aliceToken, body: callTool("list_recordings") });
    const bobResponse = post(base, { token: bobToken, body: callTool("list_recordings") });

    // Both requests are inside the API at the same time; release them in reverse order.
    await expect.poll(() => fake.pending.length).toBe(2);
    const order = fake.pending.map((p) => p.upn);
    expect(order.sort()).toEqual([ALICE, BOB]);
    for (const p of [...fake.pending].reverse()) p.release();

    const [aliceText, bobText] = await Promise.all([
      aliceResponse.then(toolText),
      bobResponse.then(toolText),
    ]);
    expect(aliceText).toContain(`rec-of-${ALICE}`);
    expect(aliceText).not.toContain(BOB);
    expect(bobText).toContain(`rec-of-${BOB}`);
    expect(bobText).not.toContain(ALICE);
  });

  it("shares the access cache across requests of one caller, never across callers", async () => {
    const { base, fake } = await start();
    const aliceToken = await sign(ALICE);
    for (let i = 0; i < 2; i += 1) {
      const text = await toolText(
        await post(base, {
          token: aliceToken,
          body: callTool("get_transcript", { id: ALICE_RECORDING }),
        }),
      );
      expect(text).toContain("Good morning");
    }
    const lookups = () => fake.calls.filter((c) => c.method === "getRecording").length;
    expect(lookups()).toBe(1);

    const bobText = await toolText(
      await post(base, {
        token: await sign(BOB),
        body: callTool("get_transcript", { id: ALICE_RECORDING }),
      }),
    );
    expect(bobText).toMatch(/not found/i);
    expect(bobText).not.toContain("Good morning");
    expect(lookups()).toBe(2);
    expect(fake.calls.filter((c) => c.method === "getTranscript")).toHaveLength(2);
  });
});

/**
 * An API and token source that record every property access: the anonymous discovery path must
 * not touch either of them at all.
 */
function untouchable() {
  const touched: string[] = [];
  const trap = (label: string) =>
    new Proxy(
      {},
      {
        get(_target, property) {
          touched.push(`${label}.${String(property)}`);
          return () => {
            throw new Error("must not be called");
          };
        },
      },
    );
  return {
    api: trap("api") as unknown as MeetingInsightsApi,
    tokens: trap("tokens") as unknown as typeof tokens,
    touched,
  };
}

async function startUntouchable() {
  const logger = memoryLogger();
  const verifier = createCallerVerifier({
    jwksUrl: await startJwks(),
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  if (!config.ok || config.mode !== "gateway") throw new Error("unreachable");
  const fake = untouchable();
  gateway = await startGatewayServer({
    config,
    deps: { api: fake.api, tokens: fake.tokens },
    verifier,
    logger,
    host: "127.0.0.1",
    port: 0,
  });
  return { base: `http://127.0.0.1:${gateway.port}`, logger, touched: fake.touched };
}

const notification = (method: string) => JSON.stringify({ jsonrpc: "2.0", method });

describe("anonymous discovery (secret, no Authorization)", () => {
  it("initialize → 200 with a valid initialize result", async () => {
    const { base, touched } = await startUntouchable();
    const response = await post(base);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string }; capabilities: object };
    };
    expect(body.result.serverInfo.name).toBe("meeting-insights-mcp");
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.capabilities).toHaveProperty("tools");
    expect(touched).toEqual([]);
  });

  it("notifications/initialized → 202", async () => {
    const { base, touched } = await startUntouchable();
    const response = await post(base, { body: notification("notifications/initialized") });
    expect(response.status).toBe(202);
    await response.body?.cancel();
    expect(touched).toEqual([]);
  });

  it("ping → 200 with an empty result", async () => {
    const { base, touched } = await startUntouchable();
    const response = await post(base, { body: rpc("ping") });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", result: {} });
    expect(touched).toEqual([]);
  });

  it("tools/list → exactly the 10 gateway tools an authenticated caller sees", async () => {
    const { base, touched } = await startUntouchable();
    const anonymous = await post(base, { body: rpc("tools/list") });
    expect(anonymous.status).toBe(200);
    const anonymousTools = ((await anonymous.json()) as { result: { tools: unknown[] } }).result
      .tools;
    expect(touched).toEqual([]);

    const signed = await post(base, { token: await sign(ALICE), body: rpc("tools/list") });
    expect(signed.status).toBe(200);
    const signedTools = ((await signed.json()) as { result: { tools: unknown[] } }).result.tools;

    expect(anonymousTools).toHaveLength(10);
    expect(anonymousTools).toEqual(signedTools);
    const names = (anonymousTools as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain("get_audit_logs");
    expect(names).not.toContain("get_system_activity_logs");
    expect(names).not.toContain("get_api_activity_logs");
  });

  it("an allowed batch is served", async () => {
    const { base, touched } = await startUntouchable();
    const body = JSON.stringify([
      { jsonrpc: "2.0", id: nextId++, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    const response = await post(base, { body });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(touched).toEqual([]);
  });

  it("any other message → 401 and nothing touched", async () => {
    const { base, touched } = await startUntouchable();
    const bodies = [
      callTool("list_recordings"),
      callTool("check_connection"),
      rpc("resources/list"),
      rpc("resources/read", { uri: "meetinginsights://recording/rec-alice" }),
      rpc("resources/templates/list"),
      rpc("prompts/list"),
      rpc("prompts/get", { name: "meeting_brief", arguments: { id: "rec-alice" } }),
      rpc("completion/complete"),
      rpc("unknown/method"),
      notification("notifications/cancelled"),
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: 42 }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "Initialize" }),
      JSON.stringify("initialize"),
      JSON.stringify(null),
      JSON.stringify([]),
      `[${INITIALIZE()},${callTool("list_recordings")}]`,
      `[${rpc("ping")},${rpc("resources/list")}]`,
    ];
    for (const body of bodies) {
      const response = await post(base, { body });
      expect(response.status, body).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toMatchObject({ error: { message: "unauthorized" } });
    }
    expect(touched).toEqual([]);
  });

  it("no secret, or a bad or expired token, is still 401 for discovery methods", async () => {
    const { base, touched } = await startUntouchable();
    const expired = await sign(ALICE, Math.floor(Date.now() / 1000) - 3600);
    const cases: PostOptions[] = [
      { secret: null },
      { secret: "x".repeat(40) },
      { secret: null, token: await sign(ALICE) },
      { token: "not-a-jwt" },
      { token: expired },
    ];
    for (const options of cases) {
      for (const body of [INITIALIZE(), rpc("tools/list"), rpc("ping")]) {
        const response = await post(base, { ...options, body });
        expect(response.status).toBe(401);
        await response.body?.cancel();
      }
    }
    // An empty or non-bearer Authorization header is present, so it must verify.
    for (const authorization of ["", "Basic abc"]) {
      const response = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization,
          [GATEWAY_SECRET_HEADER]: SECRET,
        },
        body: rpc("tools/list"),
      });
      expect(response.status).toBe(401);
      await response.body?.cancel();
    }
    expect(touched).toEqual([]);
  });

  it("an Authorization header with an empty value on the wire is 401, never discovery", async () => {
    const { base, touched } = await startUntouchable();
    const { port } = new URL(base);
    // Raw sockets, so no HTTP client can drop or rewrite the empty header.
    for (const line of ["Authorization:", "Authorization: ", "authorization:\t"]) {
      for (const body of [INITIALIZE(), rpc("tools/list"), rpc("ping")]) {
        const reply = await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const socket = connect(Number(port), "127.0.0.1", () => {
            socket.write(
              [
                "POST /mcp HTTP/1.1",
                "Host: 127.0.0.1",
                "Accept: application/json, text/event-stream",
                "Content-Type: application/json",
                `${GATEWAY_SECRET_HEADER}: ${SECRET}`,
                line,
                `Content-Length: ${Buffer.byteLength(body)}`,
                "Connection: close",
                "",
                body,
              ].join("\r\n"),
            );
          });
          socket.on("data", (chunk: Buffer) => chunks.push(chunk));
          socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
          socket.on("error", reject);
        });
        expect(reply.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
        expect(reply).toContain('"message":"unauthorized"');
      }
    }
    expect(touched).toEqual([]);
  });

  it("invalid JSON → 400 after the secret check; without the secret → 401", async () => {
    const { base } = await startUntouchable();
    const parse = await post(base, { body: "{not json" });
    expect(parse.status).toBe(400);
    expect(await parse.json()).toMatchObject({ error: { code: -32700 } });
    const noSecret = await post(base, { secret: null, body: "{not json" });
    expect(noSecret.status).toBe(401);
    await noSecret.body?.cancel();
  });

  it("a declared body over 1 MB → 413", async () => {
    const { base, touched } = await startUntouchable();
    // Only the headers are sent: the server answers from Content-Length and closes, so a client
    // still uploading would race the close (no JWT step delays the answer here).
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_BODY_BYTES + 1),
          [GATEWAY_SECRET_HEADER]: SECRET,
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(status).toBe(413);
    expect(touched).toEqual([]);
  });

  it("logs the methods at debug only, never headers", async () => {
    const { base, logger } = await startUntouchable();
    const response = await post(base, { body: rpc("tools/list") });
    await response.body?.cancel();
    const line = logger.lines.find((l) => l.includes("anonymous discovery request"));
    expect(line).toBeDefined();
    expect(line!.startsWith("debug ")).toBe(true);
    expect(line).toContain("tools/list");
    for (const l of logger.lines) expect(l).not.toContain(SECRET);
  });

  it("logs each method of a batch once", async () => {
    const { base, logger } = await startUntouchable();
    const batch = `[${Array.from({ length: 5 }, () => rpc("ping")).join(",")},${rpc("tools/list")}]`;
    const response = await post(base, { body: batch });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    const line = logger.lines.find((l) => l.includes("anonymous discovery request"));
    expect(line).toBe(
      'debug gateway: anonymous discovery request {"methods":["ping","tools/list"]}',
    );
  });
});

/** A LiteLLM token without an `email` claim (dashboard user, proxy admin, key with no user). */
async function signWithoutEmail(
  options: {
    exp?: number;
    audience?: string;
    key?: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  } = {},
): Promise<string> {
  return new SignJWT({ scope: "mcp" })
    .setProtectedHeader({ alg: "RS256", kid: "kid-1" })
    .setIssuer(ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setSubject("admin")
    .setIssuedAt()
    .setExpirationTime(options.exp ?? Math.floor(Date.now() / 1000) + 300)
    .sign(options.key ?? privateKey);
}

describe("signed discovery without an email claim", () => {
  it("tools/list → the same 10 gateway tools, nothing touched", async () => {
    const { base, touched } = await startUntouchable();
    const response = await post(base, { token: await signWithoutEmail(), body: rpc("tools/list") });
    expect(response.status).toBe(200);
    const tools = ((await response.json()) as { result: { tools: unknown[] } }).result.tools;
    expect(touched).toEqual([]);

    const signed = await post(base, { token: await sign(ALICE), body: rpc("tools/list") });
    const signedTools = ((await signed.json()) as { result: { tools: unknown[] } }).result.tools;
    expect(tools).toHaveLength(10);
    expect(tools).toEqual(signedTools);
  });

  it("initialize → 200", async () => {
    const { base, touched } = await startUntouchable();
    const response = await post(base, { token: await signWithoutEmail() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("meeting-insights-mcp");
    expect(touched).toEqual([]);
  });

  it("any data method → 401 and nothing touched", async () => {
    const { base, touched } = await startUntouchable();
    const token = await signWithoutEmail();
    const bodies = [
      callTool("list_recordings"),
      callTool("check_connection"),
      rpc("resources/list"),
      rpc("prompts/get", { name: "meeting_brief", arguments: { id: "rec-alice" } }),
      `[${rpc("tools/list")},${callTool("list_recordings")}]`,
    ];
    for (const body of bodies) {
      const response = await post(base, { token, body });
      expect(response.status, body).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toMatchObject({ error: { message: "unauthorized" } });
    }
    expect(touched).toEqual([]);
  });

  it("an expired, wrong-audience or badly signed token without email is still 401", async () => {
    const { base, touched } = await startUntouchable();
    const other = await generateKeyPair("RS256");
    const tokens = [
      await signWithoutEmail({ exp: Math.floor(Date.now() / 1000) - 3600 }),
      await signWithoutEmail({ audience: "other-server" }),
      await signWithoutEmail({ key: other.privateKey }),
    ];
    for (const token of tokens) {
      for (const body of [rpc("tools/list"), INITIALIZE()]) {
        const response = await post(base, { token, body });
        expect(response.status).toBe(401);
        await response.body?.cancel();
      }
    }
    expect(touched).toEqual([]);
  });

  it("logs the methods at debug only, never the token", async () => {
    const { base, logger } = await startUntouchable();
    const token = await signWithoutEmail();
    const response = await post(base, { token, body: rpc("tools/list") });
    await response.body?.cancel();
    const line = logger.lines.find((l) => l.includes("signed discovery request without email"));
    expect(line).toBeDefined();
    expect(line!.startsWith("debug ")).toBe(true);
    expect(line).toContain("tools/list");
    for (const l of logger.lines) {
      expect(l).not.toContain(token);
      expect(l).not.toContain(SECRET);
    }
  });

  it("a data call logs the no-email reason", async () => {
    const { base, logger } = await startUntouchable();
    const response = await post(base, {
      token: await signWithoutEmail(),
      body: callTool("list_recordings"),
    });
    expect(response.status).toBe(401);
    await response.body?.cancel();
    const line = logger.lines.find((l) => l.includes("request rejected"));
    expect(line).toContain("no email claim");
  });
});

describe("admin callers over HTTP", () => {
  const toolNames = async (response: Response) =>
    ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (t) => t.name,
    );

  it("an admin sees all 13 tools, org-wide lists, others' recordings and the audit logs", async () => {
    const { base, fake } = await start(fakeApi(), adminConfig());
    const token = await sign(GATEWAY_ADMIN);

    const names = await toolNames(await post(base, { token, body: rpc("tools/list") }));
    expect(names).toHaveLength(13);
    expect(names).toContain("get_audit_logs");
    expect(names).toContain("get_system_activity_logs");
    expect(names).toContain("get_api_activity_logs");

    const list = await toolText(await post(base, { token, body: callTool("list_recordings") }));
    expect(list).toContain(BOB_RECORDING);
    expect(fake.calls.map((c) => c.method)).toEqual(["listRecordings"]);

    const other = await toolText(
      await post(base, { token, body: callTool("get_recording", { id: BOB_RECORDING }) }),
    );
    expect(other).toContain(BOB_RECORDING);
    expect(other).toContain(BOB);

    const logs = await toolText(
      await post(base, {
        token,
        body: callTool("get_audit_logs", { from: "2026-06-01T00:00:00Z" }),
      }),
    );
    expect(logs).toContain("login");
    expect(fake.calls.map((c) => c.method)).toContain("getAuditLogs");

    const prompts = await post(base, { token, body: rpc("prompts/list") });
    const promptNames = (
      (await prompts.json()) as { result: { prompts: Array<{ name: string }> } }
    ).result.prompts.map((p) => p.name);
    expect(promptNames).toContain("audit_review");
  });

  it("check_connection reports gateway-admin and the caller", async () => {
    const { base } = await start(fakeApi(), adminConfig());
    const text = await toolText(
      await post(base, { token: await sign(GATEWAY_ADMIN), body: callTool("check_connection") }),
    );
    expect(JSON.parse(text)).toMatchObject({ mode: "gateway-admin", caller: GATEWAY_ADMIN });
  });

  it("a non-admin caller is unchanged when admins are configured", async () => {
    const { base, fake } = await start(fakeApi(), adminConfig());
    const token = await sign(ALICE);
    const names = await toolNames(await post(base, { token, body: rpc("tools/list") }));
    expect(names).toHaveLength(10);
    expect(names).not.toContain("get_audit_logs");

    const list = await toolText(await post(base, { token, body: callTool("list_recordings") }));
    expect(list).toContain(`rec-of-${ALICE}`);
    expect(list).not.toContain(BOB_RECORDING);
    const other = await toolText(
      await post(base, { token, body: callTool("get_recording", { id: BOB_RECORDING }) }),
    );
    expect(other).toMatch(/not found/i);
    expect(fake.calls.map((c) => c.method)).not.toContain("listRecordings");
  });

  it("a plus-tag or subdomain variant of the admin email is not admin", async () => {
    const { base, fake } = await start(fakeApi(), adminConfig());
    for (const email of ["admin+ops@example.com", "admin@mail.example.com"]) {
      const token = await sign(email);
      const names = await toolNames(await post(base, { token, body: rpc("tools/list") }));
      expect(names).toHaveLength(10);
      const list = await toolText(await post(base, { token, body: callTool("list_recordings") }));
      expect(list).not.toContain(BOB_RECORDING);
    }
    expect(fake.calls.map((c) => c.method)).not.toContain("listRecordings");
  });

  it("discovery without a token or without an email is never admin", async () => {
    const { base, fake } = await start(fakeApi(), adminConfig());
    for (const token of [undefined, await signWithoutEmail()]) {
      const names = await toolNames(
        await post(base, { ...(token ? { token } : {}), body: rpc("tools/list") }),
      );
      expect(names).toHaveLength(10);
      const call = await post(base, {
        ...(token ? { token } : {}),
        body: callTool("list_recordings"),
      });
      expect(call.status).toBe(401);
      await call.body?.cancel();
    }
    expect(fake.calls).toEqual([]);
  });

  it("logs the admin caller at info without the email", async () => {
    const { base, logger } = await start(fakeApi(), adminConfig());
    await toolText(
      await post(base, { token: await sign(GATEWAY_ADMIN), body: callTool("list_recordings") }),
    );
    const visible = logger.lines.filter((l) => !l.startsWith("debug "));
    expect(visible.filter((l) => l.includes("admin caller"))).toHaveLength(1);
    for (const line of visible) expect(line).not.toMatch(/@example\.com/);
  });
});

describe("request body", () => {
  // The tests below size their bodies from the constant, so pin its value here.
  it("the limit is 1 MiB", () => {
    expect(MAX_BODY_BYTES).toBe(1_048_576);
  });

  it("over 1 MB → 413", async () => {
    const { base, fake } = await start();
    const response = await post(base, {
      token: await sign(ALICE),
      body: " ".repeat(MAX_BODY_BYTES + 1),
    });
    expect(response.status).toBe(413);
    await response.body?.cancel();
    expect(fake.calls).toEqual([]);
  });

  it("a chunked body (no Content-Length) over 1 MB → 413", async () => {
    const { base, fake } = await start();
    const chunk = new TextEncoder().encode(" ".repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_BODY_BYTES) return controller.close();
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${await sign(ALICE)}`,
        [GATEWAY_SECRET_HEADER]: SECRET,
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(413);
    await response.body?.cancel();
    expect(fake.calls).toEqual([]);
  });

  it("invalid JSON → 400 with JSON-RPC -32700", async () => {
    const { base } = await start();
    const response = await post(base, { token: await sign(ALICE), body: "{not json" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 } });
  });
});

describe("logging", () => {
  it.each([
    ["no admins", plainConfig, 0],
    ["two admins", adminConfig("admin@example.com, ops@example.com"), 2],
  ])("the startup line gives the admin count, never the emails: %s", async (_l, cfg, count) => {
    const { logger } = await start(fakeApi(), cfg);
    const line = logger.lines.find((l) => l.includes("listening"));
    expect(line).toMatch(/^info /);
    expect(line).toContain(`(admins: ${count})`);
    for (const l of logger.lines) expect(l).not.toMatch(/@example\.com/);
  });

  it("never logs a token, the secret or an email above debug level", async () => {
    const { base, logger } = await start();
    const token = await sign(ALICE);
    await toolText(await post(base, { token, body: callTool("list_recordings") }));
    const rejected = await post(base, { token, secret: "x".repeat(40) });
    await rejected.body?.cancel();
    const badToken = await post(base, { token: `${token}x` });
    await badToken.body?.cancel();

    const visible = logger.lines.filter((line) => !line.startsWith("debug "));
    expect(visible.some((line) => line.includes("listening"))).toBe(true);
    for (const line of logger.lines) {
      expect(line).not.toContain(token);
      expect(line).not.toContain(SECRET);
    }
    for (const line of visible) expect(line).not.toMatch(/@example\.com/);
  });
});

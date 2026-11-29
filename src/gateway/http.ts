// Gateway-mode HTTP server: stateless Streamable HTTP behind LiteLLM, one McpServer per request,
// bound to the caller identified by the LiteLLM-signed JWT. Unsigned requests (LiteLLM's health
// checks and session handshake) and validly signed tokens without an email (LiteLLM's dashboard
// user, proxy admin, keys with no user email) may only discover the server, never reach data.
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { canonicalEmail, type ConfigResult } from "../config.js";
import type { Logger } from "../logger.js";
import {
  createServer,
  type MeetingInsightsApi,
  type ServerDeps,
  type TokenSource,
} from "../server.js";
import { createAccessCache, type AccessCache } from "./access-cache.js";
import { AuthError, checkGatewaySecret, type CallerVerifier } from "./auth.js";
import { createDeniedApi, createScopedApi, NOT_PERMITTED } from "./scoped-api.js";

/** Header LiteLLM sends only to this server (`static_headers`); blocks replayed tokens. */
export const GATEWAY_SECRET_HEADER = "x-meetinginsights-gateway-secret";
export const MAX_BODY_BYTES = 1024 * 1024;
export const ACCESS_CACHE_TTL_MS = 60_000;
export const ACCESS_CACHE_MAX_ENTRIES = 500;

/**
 * The only JSON-RPC methods a request without `Authorization` may carry. LiteLLM sends its health
 * checks and session handshake unsigned; none of these exposes user data (the gateway tool list
 * is static and the same for every non-admin caller).
 */
export const DISCOVERY_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
]);

/** Placeholder caller of the anonymous discovery server; deliberately not an email. */
export const DISCOVERY_CALLER = "anonymous-discovery";

type GatewayConfigResult = Extract<ConfigResult, { ok: true; mode: "gateway" }>;

/** The org-wide API client and token source; never handed to a tool unscoped. */
export interface GatewayBaseDeps {
  readonly api: MeetingInsightsApi;
  readonly tokens: TokenSource;
  /** Clock for default time windows; defaults to Date.now. */
  readonly now?: () => number;
}

export interface GatewayServerOptions {
  readonly config: GatewayConfigResult;
  readonly deps: GatewayBaseDeps;
  readonly verifier: CallerVerifier;
  readonly logger: Logger;
  /** Overrides `config.gateway.httpHost` (tests). */
  readonly host?: string;
  /** Overrides `config.gateway.httpPort`; 0 picks a free port (tests). */
  readonly port?: number;
}

export interface GatewayServer {
  readonly host: string;
  /** The bound port (useful with port 0). */
  readonly port: number;
  /** Stops accepting connections and resolves once open requests are done. */
  close(): Promise<void>;
}

/**
 * The per-request server deps. The scoped API and `access` are built from the same `caller`
 * here and only here, so they can never name different callers.
 *
 * This is also the only place that decides an admin caller: an exact (canonical, see
 * `canonicalEmail`) match in MeetingInsights_GATEWAY_ADMIN_EMAILS gets the org-wide API and gateway-admin access,
 * the same data and tools as local mode. It is the only unscoped gateway path; discovery
 * requests never get here.
 */
export function buildRequestDeps(options: {
  config: GatewayConfigResult;
  base: GatewayBaseDeps;
  caller: string;
  cache: AccessCache;
  logger: Logger;
}): ServerDeps {
  const { config, base, caller, cache, logger } = options;
  // The same canonical form as the verifier and the admin list; a malformed caller is not
  // admin and is refused by createScopedApi below.
  const normalized = canonicalEmail(caller);
  if (normalized && config.config.gateway.adminEmails.includes(normalized)) {
    // No email above debug.
    logger.info("gateway: admin caller");
    logger.debug("gateway: admin caller", { caller: normalized });
    return {
      config,
      api: base.api,
      tokens: base.tokens,
      logger,
      access: { mode: "gateway-admin", caller: normalized },
      ...(base.now ? { now: base.now } : {}),
    };
  }
  return {
    config,
    api: createScopedApi(base.api, caller, { cache, logger }),
    tokens: base.tokens,
    logger,
    access: { mode: "gateway", caller },
    ...(base.now ? { now: base.now } : {}),
  };
}

/** A token source that never yields a token (the discovery server must not call the API). */
const DENIED_TOKENS: TokenSource = Object.freeze({
  getToken: async (): Promise<never> => {
    throw NOT_PERMITTED;
  },
  status: () => ({ hasToken: false as const }),
});

/**
 * The deps of an unsigned discovery request: gateway access with a placeholder caller, an API
 * that refuses everything and no token. Nothing here references the org-wide client.
 */
export function buildDiscoveryDeps(options: {
  config: GatewayConfigResult;
  logger: Logger;
}): ServerDeps {
  return {
    config: options.config,
    api: createDeniedApi(),
    tokens: DENIED_TOKENS,
    logger: options.logger,
    access: { mode: "gateway", caller: DISCOVERY_CALLER },
  };
}

/**
 * The method names of a parsed body when every message (a single object or a non-empty batch) is
 * a request or notification in DISCOVERY_METHODS; otherwise undefined.
 */
export function discoveryMethods(parsed: unknown): string[] | undefined {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (messages.length === 0) return undefined;
  const methods: string[] = [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return undefined;
    }
    const method = (message as { method?: unknown }).method;
    if (typeof method !== "string" || !DISCOVERY_METHODS.has(method)) return undefined;
    methods.push(method);
  }
  return methods;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

const rpcError = (code: number, message: string) => ({
  jsonrpc: "2.0",
  error: { code, message },
  id: null,
});

function unauthorized(res: ServerResponse): void {
  sendJson(res, 401, rpcError(-32001, "unauthorized"), { "www-authenticate": "Bearer" });
}

type BodyResult = { ok: true; text: string } | { ok: false };

/** Reads the body up to MAX_BODY_BYTES; `ok: false` once it is larger. */
function readBody(req: IncomingMessage): Promise<BodyResult> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return Promise.resolve({ ok: false });
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        chunks.length = 0;
        resolve({ ok: false });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

function pathOf(req: IncomingMessage): string {
  const url = req.url ?? "/";
  const end = url.indexOf("?");
  return end === -1 ? url : url.slice(0, end);
}

/** Starts the gateway HTTP server and resolves once it listens. */
export async function startGatewayServer(options: GatewayServerOptions): Promise<GatewayServer> {
  const { config, deps, verifier, logger } = options;
  const settings = config.config.gateway;
  // One cache for the whole process; entries are keyed per caller inside.
  const cache = createAccessCache({
    ttlMs: ACCESS_CACHE_TTL_MS,
    maxEntries: ACCESS_CACHE_MAX_ENTRIES,
  });

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Secret first: a token replayed by another MCP server never reaches JWT verification.
    if (!checkGatewaySecret(settings.secret, req.headers[GATEWAY_SECRET_HEADER])) {
      logger.debug("gateway: request rejected", { reason: "gateway secret" });
      return unauthorized(res);
    }
    // A present Authorization header must verify; a bad token never falls back to discovery.
    // The one exception is a token that passes every check but has no email: it is treated like
    // an unsigned request (discovery only), since it is authentic but names no caller.
    const authorization = req.headers.authorization;
    let caller: string | undefined;
    let signedWithoutEmail = false;
    if (authorization !== undefined) {
      try {
        caller = await verifier(authorization);
      } catch (error) {
        if (error instanceof AuthError && error.signedWithoutEmail) {
          signedWithoutEmail = true;
        } else {
          const reason = error instanceof AuthError ? error.reason : "verification failed";
          logger.debug("gateway: request rejected", { reason });
          return unauthorized(res);
        }
      }
    }

    const body = await readBody(req);
    if (!body.ok) {
      // The rest of the body is not read; close the connection instead of draining it.
      res.setHeader("connection", "close");
      return sendJson(res, 413, rpcError(-32600, "request body too large"));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return sendJson(res, 400, rpcError(-32700, "Parse error"));
    }

    let requestDeps: ServerDeps;
    if (caller === undefined) {
      const methods = discoveryMethods(parsed);
      if (!methods) {
        logger.debug("gateway: request rejected", {
          reason: signedWithoutEmail ? "no email claim" : "missing authorization",
        });
        return unauthorized(res);
      }
      logger.debug(
        signedWithoutEmail
          ? "gateway: signed discovery request without email"
          : "gateway: anonymous discovery request",
        // A batch may repeat one method up to the body limit: log each name once.
        { methods: [...new Set(methods)] },
      );
      requestDeps = buildDiscoveryDeps({ config, logger });
    } else {
      requestDeps = buildRequestDeps({ config, base: deps, caller, cache, logger });
    }

    const server = createServer(requestDeps);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = pathOf(req);
    if (path === "/healthz") {
      if (req.method !== "GET") {
        return sendJson(res, 405, rpcError(-32000, "method not allowed"), { allow: "GET" });
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (path !== "/mcp") return sendJson(res, 404, rpcError(-32000, "not found"));
    if (req.method !== "POST") {
      return sendJson(res, 405, rpcError(-32000, "method not allowed"), { allow: "POST" });
    }
    await handleMcp(req, res);
  };

  const http = createHttpServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      logger.error("gateway: request failed", error);
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, "internal error"));
      else res.end();
    });
  });

  const host = options.host ?? settings.httpHost;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? settings.httpPort, host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const port = (http.address() as AddressInfo).port;
  // The count shows whether the admin list was read as intended; the emails are never logged.
  logger.info(
    `meeting-insights-mcp gateway listening on ${host}:${port} ` +
      `(admins: ${settings.adminEmails.length})`,
  );

  return {
    host,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        http.close((error) => (error ? reject(error) : resolve()));
        http.closeIdleConnections();
      }),
  };
}

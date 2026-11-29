// createServer(deps): the MCP server with every tool, resource and prompt; all I/O comes in through deps (testable).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LogsApi } from "./api/logs.js";
import type { RecordingsApi } from "./api/recordings.js";
import type { TokenManager } from "./auth/token-manager.js";
import type { Config, ConfigResult } from "./config.js";
import { isScopedApi } from "./gateway/scoped-api.js";
import type { Logger } from "./logger.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { registerConnectionTool } from "./tools/connection.js";
import { registerLogTools } from "./tools/logs.js";
import { registerRecordingDetailTools } from "./tools/recording-detail.js";
import { registerRecordingListTools } from "./tools/recordings.js";
import { configError, toolError } from "./tools/result.js";
import { VERSION } from "./version.js";

export const SERVER_NAME = "meeting-insights-mcp";

/** One client object with every API operation. */
export type MeetingInsightsApi = RecordingsApi & LogsApi;

export type TokenSource = Pick<TokenManager, "getToken" | "status">;

/**
 * Who the server answers for. Local (stdio): whoever holds the API keys sees everything.
 * Gateway: one caller (email); the API must be the caller's scoped API.
 * Gateway-admin: a caller listed in MeetingInsights_GATEWAY_ADMIN_EMAILS; sees everything, like
 * local mode, with the org-wide API. Only buildRequestDeps (gateway/http.ts) may choose it.
 */
export type Access =
  | { readonly mode: "local" }
  | { readonly mode: "gateway"; readonly caller: string }
  | { readonly mode: "gateway-admin"; readonly caller: string };

const LOCAL: Access = Object.freeze({ mode: "local" });

export interface ServerDeps {
  config: ConfigResult;
  /** Required when the config is valid. */
  api?: MeetingInsightsApi;
  /** Required when the config is valid. */
  tokens?: TokenSource;
  logger: Logger;
  /** Clock for default time windows; defaults to Date.now. */
  now?: () => number;
  /** Defaults to local mode. */
  access?: Access;
}

/** What a tool handler gets once the config is known to be valid. */
export interface ToolContext {
  config: Config;
  api: MeetingInsightsApi;
  tokens: TokenSource;
  logger: Logger;
  now: () => number;
  access: Access;
}

/**
 * Runs a tool handler: returns the config error when the config is invalid, and turns any
 * thrown error into an isError result (listing `requiredScopes` for a 403).
 */
export type ToolRunner = (
  handler: (ctx: ToolContext) => Promise<CallToolResult>,
  requiredScopes?: readonly string[],
) => Promise<CallToolResult>;

function createRunner(deps: ServerDeps): ToolRunner {
  const { config, api, tokens, logger } = deps;
  if (config.ok && (!api || !tokens)) {
    throw new Error("createServer: api and tokens are required when the config is valid");
  }
  const ctx: ToolContext | undefined =
    config.ok && api && tokens
      ? {
          config: config.config,
          api,
          tokens,
          logger,
          now: deps.now ?? Date.now,
          access: deps.access ?? LOCAL,
        }
      : undefined;
  return async (handler, requiredScopes = []) => {
    if (!ctx) return configError(config.ok ? [] : config.errors);
    try {
      return await handler(ctx);
    } catch (error) {
      logger.debug("tool failed", error);
      return toolError(error, requiredScopes);
    }
  };
}

/**
 * Gateway mode never runs half-configured or with the org-wide API: tools, resources and
 * check_connection must only ever see the caller's scoped API.
 */
function assertGatewayDeps(deps: ServerDeps, caller: string): void {
  if (!deps.config.ok) throw new Error("createServer: gateway mode needs a valid config");
  if (!caller.trim()) throw new Error("createServer: gateway mode needs a caller");
  if (!isScopedApi(deps.api)) throw new Error("createServer: gateway mode needs a scoped API");
}

/**
 * The unscoped API in gateway mode only for a configured admin: the caller must be in the
 * gateway config's admin list (exact match; both are canonical, see `canonicalEmail`).
 */
function assertGatewayAdminDeps(deps: ServerDeps, caller: string): void {
  const { config } = deps;
  if (!config.ok || config.mode !== "gateway") {
    throw new Error("createServer: gateway-admin mode needs a valid gateway config");
  }
  if (!config.config.gateway.adminEmails.includes(caller)) {
    throw new Error("createServer: gateway-admin mode needs a configured admin caller");
  }
}

export function createServer(deps: ServerDeps): McpServer {
  const access = deps.access ?? LOCAL;
  const gateway = access.mode === "gateway";
  // The access mode alone is not trusted: a gateway config never builds the unscoped local server.
  if (deps.config.ok && deps.config.mode === "gateway" && access.mode === "local") {
    throw new Error("createServer: a gateway config needs gateway or gateway-admin access");
  }
  if (access.mode === "gateway") assertGatewayDeps(deps, access.caller);
  if (access.mode === "gateway-admin") assertGatewayAdminDeps(deps, access.caller);
  const run = createRunner(deps);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerConnectionTool(server, run, { gateway, admin: access.mode === "gateway-admin" });
  registerRecordingListTools(server, run, { gateway });
  registerRecordingDetailTools(server, run);
  // The log tools read org-wide data: not available to a single gateway caller (admins get them).
  if (!gateway) registerLogTools(server, run);
  registerResources(server, deps);
  registerPrompts(server, { gateway });
  return server;
}

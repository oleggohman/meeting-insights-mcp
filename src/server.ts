// createServer(deps): the MCP server with every tool, resource and prompt; all I/O comes in through deps (testable).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LogsApi } from "./api/logs.js";
import type { RecordingsApi } from "./api/recordings.js";
import type { TokenManager } from "./auth/token-manager.js";
import type { Config, ConfigResult } from "./config.js";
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

export interface ServerDeps {
  config: ConfigResult;
  /** Required when the config is valid. */
  api?: MeetingInsightsApi;
  /** Required when the config is valid. */
  tokens?: TokenSource;
  logger: Logger;
  /** Clock for default time windows; defaults to Date.now. */
  now?: () => number;
}

/** What a tool handler gets once the config is known to be valid. */
export interface ToolContext {
  config: Config;
  api: MeetingInsightsApi;
  tokens: TokenSource;
  logger: Logger;
  now: () => number;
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
      ? { config: config.config, api, tokens, logger, now: deps.now ?? Date.now }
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

export function createServer(deps: ServerDeps): McpServer {
  const run = createRunner(deps);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerConnectionTool(server, run);
  registerRecordingListTools(server, run);
  registerRecordingDetailTools(server, run);
  registerLogTools(server, run);
  registerResources(server, deps);
  registerPrompts(server);
  return server;
}

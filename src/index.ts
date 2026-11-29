// stdio entry: wires the real config, logger, token manager and API client into createServer.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttp } from "./api/http.js";
import { createLogsApi } from "./api/logs.js";
import { createRecordingsApi } from "./api/recordings.js";
import { TokenManager } from "./auth/token-manager.js";
import { DEFAULT_LOG_LEVEL, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createServer, type ServerDeps } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // Redact the raw env secret too, so it stays masked even when the config is invalid.
  const rawSecret = process.env.MeetingInsights_CLIENT_SECRET?.trim();
  const logger = createLogger({
    // An invalid config still carries the requested level: that is when debug lines matter most.
    level: config.ok ? config.config.logLevel : (config.logLevel ?? DEFAULT_LOG_LEVEL),
    secrets: [config.ok ? config.config.clientSecret : "", rawSecret ?? ""].filter(Boolean),
  });

  const deps: ServerDeps = { config, logger };
  if (config.ok) {
    const tokens = new TokenManager({ config: config.config, logger });
    const http = createHttp({ config: config.config, tokens, logger });
    deps.tokens = tokens;
    deps.api = { ...createRecordingsApi(http), ...createLogsApi(http) };
  } else {
    // Keep serving so tools/list works; every tool call returns the config error.
    logger.warn(`configuration incomplete: ${config.errors.join("; ")}`);
  }

  const server = createServer(deps);
  let closing = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (closing) return;
    closing = true;
    logger.info(`received ${signal}, shutting down`);
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("shutdown failed", error);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  logger.info("meeting-insights-mcp running on stdio");
}

main().catch((error: unknown) => {
  process.stderr.write(`meeting-insights-mcp failed to start: ${String(error)}\n`);
  process.exit(1);
});

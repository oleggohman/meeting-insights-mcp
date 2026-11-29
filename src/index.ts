// Entry: wires the real config, logger, token manager and API client, then serves stdio (local
// mode) or Streamable HTTP (gateway mode). planStartup chooses the path.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttp } from "./api/http.js";
import { createLogsApi } from "./api/logs.js";
import { createRecordingsApi } from "./api/recordings.js";
import { TokenManager } from "./auth/token-manager.js";
import { type Config, DEFAULT_LOG_LEVEL, loadConfig } from "./config.js";
import { createCallerVerifier } from "./gateway/auth.js";
import { startGatewayServer } from "./gateway/http.js";
import { createLogger, type Logger } from "./logger.js";
import { createServer, type MeetingInsightsApi, type ServerDeps } from "./server.js";
import { planStartup, redactionSecrets } from "./startup.js";

/** Upper bound for a graceful shutdown; after it the process exits 1 instead of hanging. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

function createApi(config: Config, logger: Logger) {
  const tokens = new TokenManager({ config, logger });
  const http = createHttp({ config, tokens, logger });
  const api: MeetingInsightsApi = { ...createRecordingsApi(http), ...createLogsApi(http) };
  return { tokens, api };
}

/** Runs `close` once on SIGINT/SIGTERM, then exits 0 (1 on failure or timeout). */
function onShutdown(logger: Logger, close: () => Promise<void>): void {
  let closing = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (closing) return;
    closing = true;
    logger.info(`received ${signal}, shutting down`);
    setTimeout(() => {
      logger.error("shutdown timed out");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    close().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("shutdown failed", error);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger({
    // An invalid config still carries the requested level: that is when debug lines matter most.
    level: config.ok ? config.config.logLevel : (config.logLevel ?? DEFAULT_LOG_LEVEL),
    secrets: redactionSecrets(process.env, config),
  });

  const plan = planStartup(config);
  if (plan.kind === "exit") {
    // Gateway mode never starts half-configured and never falls back to stdio.
    logger.error(`configuration invalid: ${plan.errors.join("; ")}`);
    // exitCode instead of exit(): lets the stderr line flush; nothing else keeps the loop alive.
    process.exitCode = 1;
    return;
  }

  if (plan.kind === "gateway" && config.ok && config.mode === "gateway") {
    const { tokens, api } = createApi(config.config, logger);
    const { jwksUrl, issuer, audience } = config.config.gateway;
    const gateway = await startGatewayServer({
      config,
      deps: { api, tokens },
      verifier: createCallerVerifier({ jwksUrl, issuer, audience }),
      logger,
    });
    onShutdown(logger, () => gateway.close());
    logger.info(`meeting-insights-mcp running in gateway mode on ${gateway.host}:${gateway.port}`);
    return;
  }

  const deps: ServerDeps = { config, logger };
  if (config.ok) {
    const { tokens, api } = createApi(config.config, logger);
    deps.tokens = tokens;
    deps.api = api;
  } else {
    // Keep serving so tools/list works; every tool call returns the config error.
    logger.warn(`configuration incomplete: ${config.errors.join("; ")}`);
  }

  const server = createServer(deps);
  onShutdown(logger, () => server.close());

  await server.connect(new StdioServerTransport());
  logger.info("meeting-insights-mcp running on stdio");
}

main().catch((error: unknown) => {
  process.stderr.write(`meeting-insights-mcp failed to start: ${String(error)}\n`);
  process.exit(1);
});

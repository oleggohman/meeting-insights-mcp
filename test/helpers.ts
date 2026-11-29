// Shared test helpers: connect an SDK Client to createServer() over the in-memory transport.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type ConfigResult } from "../src/config.js";
import { createAccessCache } from "../src/gateway/access-cache.js";
import { createScopedApi } from "../src/gateway/scoped-api.js";
import type { Logger } from "../src/logger.js";
import { createServer, type MeetingInsightsApi, type ServerDeps } from "../src/server.js";

export async function connect(deps: ServerDeps) {
  const server = createServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Logger that records every line, for asserting what would reach stderr. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const log = (level: string) => (message: string, data?: unknown) =>
    void lines.push(`${level} ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
  return { lines, debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}

/** Text of the single content block of a tool result. */
export function resultText(result: object): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  if (content.length !== 1 || content[0]!.type !== "text") {
    throw new Error("expected exactly one text content block");
  }
  return content[0]!.text!;
}

/** Placeholder caller of the gateway tests (the owner of the recording fixtures). */
export const GATEWAY_CALLER = "user.one@example.com";

/** Placeholder admin caller (MeetingInsights_GATEWAY_ADMIN_EMAILS) of the gateway tests. */
export const GATEWAY_ADMIN = "admin@example.com";

/** A valid gateway-mode config (placeholder hosts and a 32+ character secret); `extra` adds vars. */
export function gatewayConfig(extra: Record<string, string> = {}): ConfigResult {
  const result = loadConfig({
    MeetingInsights_MODE: "gateway",
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: "client-secret-value",
    MeetingInsights_HOST: "api.example.com",
    MeetingInsights_IAM_HOST: "iam.example.com",
    MeetingInsights_AUTH_JWKS_URL: "http://litellm.example.com/.well-known/jwks.json",
    MeetingInsights_AUTH_ISSUER: "litellm",
    MeetingInsights_AUTH_AUDIENCE: "meeting-insights",
    MeetingInsights_GATEWAY_SECRET: "gateway-secret-value-0123456789abcdef",
    ...extra,
  });
  if (!result.ok || result.mode !== "gateway") throw new Error("expected a gateway config");
  return result;
}

/** Gateway-mode deps: `underlying` (a fake API) wrapped in a scoped API for `caller`, with a fresh cache. */
export function gatewayDeps(
  underlying: object,
  options: { caller?: string; logger?: Logger; now?: () => number } = {},
): ServerDeps {
  const caller = options.caller ?? GATEWAY_CALLER;
  const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500 });
  return {
    config: gatewayConfig(),
    api: createScopedApi(underlying as unknown as MeetingInsightsApi, caller, { cache }),
    tokens: {
      getToken: async () => "token",
      status: () => ({
        hasToken: true,
        expiresAt: "2026-06-15T12:15:00.000Z",
        expiresInSeconds: 900,
      }),
    },
    logger: options.logger ?? memoryLogger(),
    access: { mode: "gateway", caller },
    ...(options.now ? { now: options.now } : {}),
  };
}

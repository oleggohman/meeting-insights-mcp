// Startup decisions for the entry point, kept pure so they are testable without spawning.
import type { ConfigResult } from "./config.js";

/**
 * Which path the entry point takes:
 * - `stdio`: local mode; an incomplete local config still serves stdio with the config error.
 * - `gateway`: a complete gateway config; serve Streamable HTTP, never stdio.
 * - `exit`: a gateway config error or an unknown mode; log `errors` (names only) and exit non-zero.
 */
export type StartupPlan =
  | { readonly kind: "stdio" }
  | { readonly kind: "gateway" }
  | { readonly kind: "exit"; readonly errors: readonly string[] };

export function planStartup(config: ConfigResult): StartupPlan {
  if (config.ok) return { kind: config.mode === "gateway" ? "gateway" : "stdio" };
  if (config.mode === "local") return { kind: "stdio" };
  return { kind: "exit", errors: config.errors };
}

/**
 * Literal values the logger masks: the client and gateway secrets from the config and, so they
 * stay masked even when the config is invalid, the raw (trimmed) env values.
 */
export function redactionSecrets(
  env: Record<string, string | undefined>,
  config: ConfigResult,
): string[] {
  const values = [
    config.ok ? config.config.clientSecret : undefined,
    config.ok ? config.config.gateway?.secret : undefined,
    env.MeetingInsights_CLIENT_SECRET?.trim(),
    env.MeetingInsights_GATEWAY_SECRET?.trim(),
  ];
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

// Reads and validates the MeetingInsights_* environment variables (the only config source).

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  readonly clientId: string;
  /** Non-enumerable: never shows up in JSON.stringify, Object.keys or inspect. */
  readonly clientSecret: string;
  /** Bare, lower-case FQDN of the API host (no scheme, port or path). */
  readonly host: string;
  /** Bare, lower-case FQDN of the IAM (token) host. */
  readonly iamHost: string;
  readonly timeoutMs: number;
  readonly logLevel: LogLevel;
}

/** The failure branch still carries the log level, so startup diagnostics honour it. */
export type ConfigResult =
  { ok: true; config: Config } | { ok: false; errors: string[]; logLevel?: LogLevel };

/** EMEA SaaS region; set MeetingInsights_HOST for other regions or installations. */
export const DEFAULT_HOST = "emea.meetinginsights.com";
export const DEFAULT_IAM_HOST = "iam.audiocodesaas.com";
export const DEFAULT_TIMEOUT_MS = 30000;
/** Largest delay a Node timer takes (2^31 - 1 ms); above it the timeout would fire after 1 ms. */
export const MAX_TIMEOUT_MS = 2147483647;
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
// At least two labels; the TLD must start with a letter, which rejects IP addresses.
const FQDN_RE = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);

/** Reads a var, treating an empty or whitespace-only string as unset. */
function read(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Accepts a bare FQDN or `https://FQDN[/]` and returns the bare lower-case FQDN.
 * Rejects other schemes, userinfo, ports, paths, query strings and fragments.
 */
export function normalizeHost(raw: string): string | undefined {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("https://")) host = host.slice("https://".length);
  if (host.endsWith("/")) host = host.slice(0, -1);
  return FQDN_RE.test(host) ? host : undefined;
}

// Error messages never echo the raw value, so a secret pasted into the wrong var cannot leak.
function hostError(name: string): string {
  return `${name} must be a hostname (FQDN) or https://FQDN, without port, path, query or credentials`;
}

/** Loads the config from `env`, the only source read. */
export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const errors: string[] = [];

  const clientId = read(env, "MeetingInsights_CLIENT_ID");
  const clientSecret = read(env, "MeetingInsights_CLIENT_SECRET");
  if (!clientId) errors.push("MeetingInsights_CLIENT_ID is not set");
  if (!clientSecret) errors.push("MeetingInsights_CLIENT_SECRET is not set");

  // Optional: unset or empty falls back to the EMEA SaaS region.
  const rawHost = read(env, "MeetingInsights_HOST");
  const host = normalizeHost(rawHost ?? DEFAULT_HOST);
  if (!host) errors.push(hostError("MeetingInsights_HOST"));

  const rawIamHost = read(env, "MeetingInsights_IAM_HOST") ?? DEFAULT_IAM_HOST;
  const iamHost = normalizeHost(rawIamHost);
  if (!iamHost) errors.push(hostError("MeetingInsights_IAM_HOST"));

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = read(env, "MeetingInsights_TIMEOUT_MS");
  if (rawTimeout !== undefined) {
    timeoutMs = /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : NaN;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      errors.push(
        `MeetingInsights_TIMEOUT_MS must be a positive integer (milliseconds), at most ${MAX_TIMEOUT_MS}`,
      );
    }
  }

  let logLevel = DEFAULT_LOG_LEVEL;
  const rawLevel = read(env, "MeetingInsights_LOG_LEVEL")?.toLowerCase();
  if (rawLevel !== undefined) {
    if ((LOG_LEVELS as readonly string[]).includes(rawLevel)) {
      logLevel = rawLevel as LogLevel;
    } else {
      errors.push(`MeetingInsights_LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);
    }
  }

  if (errors.length > 0 || !clientId || !clientSecret || !host || !iamHost) {
    return { ok: false, errors, logLevel };
  }

  const config = { clientId, host, iamHost, timeoutMs, logLevel } as Config;
  Object.defineProperty(config, "clientSecret", {
    value: clientSecret,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return { ok: true, config: Object.freeze(config) };
}

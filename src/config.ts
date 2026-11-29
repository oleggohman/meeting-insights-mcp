// Reads and validates the MeetingInsights_* environment variables (the only config source).

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const MODES = ["local", "gateway"] as const;
export type Mode = (typeof MODES)[number];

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
  /** Present only in gateway mode. */
  readonly gateway?: GatewaySettings;
}

/** Settings read only in gateway mode (Streamable HTTP behind LiteLLM). */
export interface GatewaySettings {
  readonly httpHost: string;
  readonly httpPort: number;
  /** http(s) URL of the JWKS that signs the caller tokens. */
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
  /** Non-enumerable, like the client secret. */
  readonly secret: string;
  /**
   * Canonical caller emails that see all data, like local mode (MeetingInsights_GATEWAY_ADMIN_EMAILS).
   * Empty by default: nobody is admin.
   */
  readonly adminEmails: readonly string[];
}

export type GatewayConfig = Config & { readonly gateway: GatewaySettings };

/**
 * The failure branch still carries the log level, so startup diagnostics honour it, and the
 * mode, so the entry point can refuse to fall back to stdio: "invalid" marks an unparseable mode.
 */
export type ConfigResult =
  // `mode` is optional here so a hand-built `{ ok: true, config }` still means local mode.
  | { ok: true; mode?: "local"; config: Config }
  | { ok: true; mode: "gateway"; config: GatewayConfig }
  | { ok: false; errors: string[]; logLevel?: LogLevel; mode: Mode | "invalid" };

/** EMEA SaaS region; set MeetingInsights_HOST for other regions or installations. */
export const DEFAULT_HOST = "emea.meetinginsights.com";
export const DEFAULT_IAM_HOST = "iam.audiocodesaas.com";
export const DEFAULT_TIMEOUT_MS = 30000;
/** Largest delay a Node timer takes (2^31 - 1 ms); above it the timeout would fire after 1 ms. */
export const MAX_TIMEOUT_MS = 2147483647;
export const DEFAULT_LOG_LEVEL: LogLevel = "info";
export const DEFAULT_MODE: Mode = "local";
/** Listen on every interface by default: the gateway runs in a container. */
export const DEFAULT_HTTP_HOST = "0.0.0.0";
export const DEFAULT_HTTP_PORT = 8080;
export const MIN_GATEWAY_SECRET_LENGTH = 32;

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

// Exactly one "@" with a non-empty local part and domain; no whitespace, no control, format,
// unassigned or private-use character (Unicode category C, e.g. U+FEFF or U+200B) and no other
// invisible (default-ignorable) code point, e.g. a variation selector or a filler.
const EMAIL_RE =
  /^[^\s@\p{C}\p{Default_Ignorable_Code_Point}]+@[^\s@\p{C}\p{Default_Ignorable_Code_Point}]+$/u;

/** Longest email address accepted (RFC 3696 erratum: 64 + "@" + 255). */
const MAX_EMAIL_LENGTH = 320;

/**
 * Removes leading and trailing ASCII spaces (U+0020 only) in linear time. A regex such as
 * `/ +$/` backtracks quadratically on a long interior run of spaces.
 */
export function stripSpaces(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 0x20) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 0x20) end -= 1;
  return raw.slice(start, end);
}

/**
 * The one canonical form of an email used for every identity comparison (the caller's `email`
 * claim, the admin list, `upn` arguments, recording owners and participants). Nothing is folded
 * onto another address: only surrounding ASCII spaces are removed and only A-Z is lower-cased.
 * Undefined, never a "repaired" value, when the input has any other whitespace, a control or
 * format character, is longer than 320 characters, or is not NFKC-normalized (the Kelvin sign,
 * fullwidth or decomposed letters) before or after folding. Other letters are compared exactly
 * as written. Idempotent.
 */
export function canonicalEmail(raw: string): string | undefined {
  const email = stripSpaces(raw);
  // Checked first, so the work below is bounded whatever the caller sends.
  if (email.length > MAX_EMAIL_LENGTH) return undefined;
  if (!EMAIL_RE.test(email) || email.normalize("NFKC") !== email) return undefined;
  const folded = email.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return folded.normalize("NFKC") === folded ? folded : undefined;
}

// Signs of a mistyped list entry that would load but never match a caller: quotes kept by
// `docker --env-file`, "Name <address>", a wildcard, or a scheme or port.
const MISTYPED_ENTRY_RE = /["<>*:]|^'|'$/;

/**
 * Parses a comma-separated email list into canonical emails (see `canonicalEmail`), with empty
 * entries and duplicates dropped. Undefined when an entry is not a well-formed email or looks
 * mistyped.
 */
function parseEmailList(raw: string | undefined): string[] | undefined {
  const emails: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    if (part.replace(/ /g, "") === "") continue;
    const email = canonicalEmail(part);
    if (!email || MISTYPED_ENTRY_RE.test(email)) return undefined;
    if (!emails.includes(email)) emails.push(email);
  }
  return emails;
}

// Error messages never echo the raw value, so a secret pasted into the wrong var cannot leak.
function hostError(name: string): string {
  return `${name} must be a hostname (FQDN) or https://FQDN, without port, path, query or credentials`;
}

/** Defines `key` as a non-enumerable, read-only property, so it never gets serialized. */
function hide(target: object, key: string, value: string): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/** True for an http(s) URL without userinfo (http is allowed on the private Docker network). */
function isHttpUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
}

/** Reads the gateway-only settings, pushing every problem to `errors`. */
function loadGatewaySettings(
  env: Record<string, string | undefined>,
  errors: string[],
): GatewaySettings | undefined {
  const httpHost = read(env, "MeetingInsights_HTTP_HOST") ?? DEFAULT_HTTP_HOST;

  let httpPort = DEFAULT_HTTP_PORT;
  const rawPort = read(env, "MeetingInsights_HTTP_PORT");
  if (rawPort !== undefined) {
    httpPort = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
    if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
      errors.push("MeetingInsights_HTTP_PORT must be an integer from 1 to 65535");
    }
  }

  const jwksUrl = read(env, "MeetingInsights_AUTH_JWKS_URL");
  if (!jwksUrl) errors.push("MeetingInsights_AUTH_JWKS_URL is not set");
  else if (!isHttpUrl(jwksUrl)) {
    errors.push(
      "MeetingInsights_AUTH_JWKS_URL must be an http:// or https:// URL without credentials",
    );
  }

  const issuer = read(env, "MeetingInsights_AUTH_ISSUER");
  if (!issuer) errors.push("MeetingInsights_AUTH_ISSUER is not set");
  const audience = read(env, "MeetingInsights_AUTH_AUDIENCE");
  if (!audience) errors.push("MeetingInsights_AUTH_AUDIENCE is not set");

  const secret = read(env, "MeetingInsights_GATEWAY_SECRET");
  if (!secret) errors.push("MeetingInsights_GATEWAY_SECRET is not set");
  else if (secret.length < MIN_GATEWAY_SECRET_LENGTH) {
    errors.push(
      `MeetingInsights_GATEWAY_SECRET must be at least ${MIN_GATEWAY_SECRET_LENGTH} characters`,
    );
  }

  const adminEmails = parseEmailList(read(env, "MeetingInsights_GATEWAY_ADMIN_EMAILS"));
  if (!adminEmails) {
    errors.push(
      "MeetingInsights_GATEWAY_ADMIN_EMAILS must be a comma-separated list of email addresses",
    );
  }

  if (errors.length > 0 || !jwksUrl || !issuer || !audience || !secret || !adminEmails) {
    return undefined;
  }
  const settings = {
    httpHost,
    httpPort,
    jwksUrl,
    issuer,
    audience,
    adminEmails: Object.freeze(adminEmails),
  } as GatewaySettings;
  hide(settings, "secret", secret);
  return Object.freeze(settings);
}

/** Loads the config from `env`, the only source read. */
export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const errors: string[] = [];

  // Unset or empty means local; an unknown value is an error and marks the result "invalid".
  let mode: Mode | "invalid" = DEFAULT_MODE;
  const rawMode = read(env, "MeetingInsights_MODE")?.toLowerCase();
  if (rawMode !== undefined) {
    if ((MODES as readonly string[]).includes(rawMode)) {
      mode = rawMode as Mode;
    } else {
      mode = "invalid";
      errors.push(`MeetingInsights_MODE must be one of: ${MODES.join(", ")}`);
    }
  }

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

  // The gateway block is read (and validated) only in gateway mode.
  const gateway = mode === "gateway" ? loadGatewaySettings(env, errors) : undefined;

  if (
    errors.length > 0 ||
    mode === "invalid" ||
    !clientId ||
    !clientSecret ||
    !host ||
    !iamHost ||
    (mode === "gateway" && !gateway)
  ) {
    return { ok: false, errors, logLevel, mode };
  }

  const config = { clientId, host, iamHost, timeoutMs, logLevel } as Config;
  if (gateway) Object.assign(config, { gateway });
  hide(config, "clientSecret", clientSecret);
  Object.freeze(config);
  return gateway
    ? { ok: true, mode: "gateway", config: config as GatewayConfig }
    : { ok: true, mode: "local", config };
}

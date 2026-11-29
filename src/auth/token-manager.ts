// Gets, caches and refreshes the client-credentials bearer token. Token values are never logged.
import { MeetingInsightsError, parseTokenError } from "../api/errors.js";
import { nextRateLimitDelay, retryAfterNote } from "../api/retry.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/** Refresh the token when fewer than this many milliseconds remain. */
export const REFRESH_MARGIN_MS = 120_000;

export interface TokenManagerOptions {
  config: Pick<Config, "clientId" | "clientSecret" | "iamHost" | "timeoutMs">;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

export type TokenStatus =
  { hasToken: false } | { hasToken: true; expiresAt: string; expiresInSeconds: number };

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const TOKEN_RE = /^[\x21-\x7e]+$/;
/** Largest time value a Date can hold (ECMAScript time range). */
const MAX_DATE_MS = 8.64e15;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class TokenManager {
  private readonly options: TokenManagerOptions;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private cached: CachedToken | undefined;
  private inFlight: Promise<string> | undefined;

  constructor(options: TokenManagerOptions) {
    this.options = options;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Returns a bearer token valid for at least 120 s; concurrent callers share one request. */
  getToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - this.now() > REFRESH_MARGIN_MS) {
      return Promise.resolve(this.cached.accessToken);
    }
    this.inFlight ??= this.requestToken().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /**
   * Drops the cached token (e.g. after an API 401), so the next call fetches a new one. With
   * `failedToken` it is dropped only when it is still that token, so a late 401 of a concurrent
   * request cannot discard a token that was refreshed in the meantime.
   */
  invalidate(failedToken?: string): void {
    if (failedToken !== undefined && this.cached?.accessToken !== failedToken) return;
    this.cached = undefined;
  }

  /** Token expiry for diagnostics; never includes the token itself. */
  status(): TokenStatus {
    if (!this.cached) return { hasToken: false };
    const { expiresAt } = this.cached;
    return {
      hasToken: true,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds: Math.max(0, Math.floor((expiresAt - this.now()) / 1000)),
    };
  }

  private async requestToken(): Promise<string> {
    const { logger } = this.options;
    let retries = 0;
    let waitedMs = 0;
    for (;;) {
      const response = await this.post();
      const body = await this.readBody(response);
      if (response.ok) return this.store(response.status, body);
      if (response.status !== 429) throw parseTokenError(response.status, body);

      const retryAfter = response.headers.get("retry-after");
      const delay = nextRateLimitDelay({ retries, waitedMs, retryAfter, now: this.now() });
      if (delay === undefined) throw rateLimitError(body, retryAfterNote(retryAfter, this.now()));
      logger?.warn("token endpoint rate limited, retrying", { delayMs: delay, retry: retries + 1 });
      await this.sleep(delay);
      retries += 1;
      waitedMs += delay;
    }
  }

  private async post(): Promise<Response> {
    const { clientId, clientSecret, iamHost, timeoutMs } = this.options.config;
    try {
      return await this.fetch(`https://${iamHost}/auth/api/v2/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "client_credentials",
        }).toString(),
        // Never re-send the client secret to another host.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw networkError(error, timeoutMs);
    }
  }

  /** Reads the body; a timeout or reset mid-body is mapped like one before the headers. */
  private async readBody(response: Response): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      throw networkError(error, this.options.config.timeoutMs);
    }
  }

  private store(status: number, body: string): string {
    let parsed: { access_token?: unknown; expires_in?: unknown } | undefined;
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      parsed = undefined;
    }
    const accessToken = parsed?.access_token;
    const expiresIn = parsed?.expires_in;
    // The token goes into a header: anything but visible ASCII (CR, LF, NUL, spaces) is refused.
    // The lifetime must be positive (0 or less would mean a token POST before every call) and
    // give a representable expiry date (status() formats it).
    const expiresAt = typeof expiresIn === "number" ? this.now() + expiresIn * 1000 : NaN;
    if (
      typeof accessToken !== "string" ||
      !TOKEN_RE.test(accessToken) ||
      typeof expiresIn !== "number" ||
      !(expiresIn > 0) ||
      !(expiresAt <= MAX_DATE_MS)
    ) {
      // Keep the server's own explanation (error / messages[].text) when it gave one.
      const explained = parseTokenError(status, body);
      if (explained.code !== "TOKEN_ENDPOINT_BLOCKED") throw explained;
      throw new MeetingInsightsError({
        code: "TOKEN_ENDPOINT_BLOCKED",
        status,
        description: `token endpoint blocked or unreachable (HTTP ${status}, unexpected token response)`,
      });
    }
    this.cached = { accessToken, expiresAt };
    this.options.logger?.debug("token acquired", { expiresInSeconds: expiresIn });
    return accessToken;
  }
}

/** `note` (see retryAfterNote) says why no retry was made when Retry-After was over the cap. */
function rateLimitError(body: string, note: string): MeetingInsightsError {
  const parsed = parseTokenError(429, body);
  const fallback = note
    ? "token endpoint rate limit exceeded"
    : "token endpoint rate limit exceeded; retries exhausted";
  return new MeetingInsightsError({
    code: "RATE_LIMIT_EXCEEDED",
    status: 429,
    description: `${parsed.code === "RATE_LIMIT_EXCEEDED" ? parsed.description : fallback}${note}`,
  });
}

function networkError(error: unknown, timeoutMs: number): MeetingInsightsError {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new MeetingInsightsError({
      code: "TIMEOUT",
      status: 0,
      description: `token request timed out after ${timeoutMs} ms`,
    });
  }
  // undici reports the real reason (DNS, TLS, refused redirect) in `cause`. Without a cause only
  // the error name is used: the message may quote the request (e.g. an invalid header value).
  const cause = error instanceof Error ? error.cause : undefined;
  const reason =
    cause instanceof Error ? cause.message : error instanceof Error ? error.name : "unknown";
  return new MeetingInsightsError({
    code: "NETWORK_ERROR",
    status: 0,
    description: `token endpoint blocked or unreachable (network error: ${reason})`,
  });
}

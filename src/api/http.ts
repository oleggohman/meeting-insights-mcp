// API request core: bearer auth, 401 retry, 429 backoff, redirects refused, timeouts, error mapping.
import type { TokenManager } from "../auth/token-manager.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { MeetingInsightsError, parseErrorResponse } from "./errors.js";
import { buildQuery, type QueryParams } from "./query.js";
import { nextRateLimitDelay, retryAfterNote } from "./retry.js";

export const API_BASE_PATH = "/api/integration/v1";

export type Accept = "application/json" | "text/vtt";

export interface RequestOptions {
  /** `text/vtt` returns the body as a string; JSON (default) returns the parsed body. */
  accept?: Accept;
  /**
   * Return only the HTTP status of a 2xx response; the body is cancelled unread
   * (e.g. to probe a transcript without downloading meeting content).
   */
  statusOnly?: boolean;
}

export interface HttpOptions {
  config: Pick<Config, "host" | "timeoutMs">;
  tokens: Pick<TokenManager, "getToken" | "invalidate">;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

export interface Http {
  /**
   * GET `https://{host}/api/integration/v1{path}{query}`. `path` must already be encoded:
   * build it with `apiPath` when it contains path parameters.
   */
  request<T = unknown>(path: string, query?: QueryParams, options?: RequestOptions): Promise<T>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Tagged template that percent-encodes every interpolated path parameter
 * (`apiPath\`/recordings/user/${upn}\``), so a value can never add segments or a query.
 */
export function apiPath(strings: TemplateStringsArray, ...values: string[]): string {
  return strings.reduce((path, literal, i) => {
    if (i === 0) return literal;
    const value = values[i - 1]!;
    if (value === "" || value === "." || value === "..") {
      throw new Error(`invalid path parameter: ${JSON.stringify(value)}`);
    }
    return path + encodeURIComponent(value) + literal;
  }, "");
}

export function createHttp(options: HttpOptions): Http {
  const { config, tokens, logger } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  async function send(url: string, accept: Accept): Promise<{ response: Response; token: string }> {
    const token = await tokens.getToken();
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept },
        // Never follow a redirect: the bearer must only ever reach the configured host.
        redirect: "error",
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      return { response, token };
    } catch (error) {
      throw networkError(error, config.timeoutMs);
    }
  }

  /** Reads the body; a timeout or reset mid-body is mapped like one before the headers. */
  async function readBody(response: Response): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      throw networkError(error, config.timeoutMs);
    }
  }

  async function request<T>(
    path: string,
    query: QueryParams = {},
    { accept = "application/json", statusOnly = false }: RequestOptions = {},
  ): Promise<T> {
    if (!path.startsWith("/")) throw new Error(`API path must start with "/"`);
    const url = `https://${config.host}${API_BASE_PATH}${path}${buildQuery(query)}`;
    let reauthenticated = false;
    let retries = 0;
    let waitedMs = 0;
    // Never log a UPN path parameter.
    const logPath = path.replace(/\/user\/[^/]+/, "/user/{upn}");
    for (;;) {
      logger?.debug("API request", { path: logPath });
      const { response, token } = await send(url, accept);
      if (response.ok && statusOnly) {
        await response.body?.cancel().catch(() => undefined);
        return response.status as T;
      }
      const body = await readBody(response);
      if (response.ok) return parseBody<T>(response, body, accept);

      if (response.status === 401 && !reauthenticated) {
        logger?.debug("API returned 401, refreshing token", { path: logPath });
        // Only the token this request used: a concurrent request may already have refreshed it.
        tokens.invalidate(token);
        reauthenticated = true;
        continue;
      }
      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        const delay = nextRateLimitDelay({ retries, waitedMs, retryAfter, now: now() });
        if (delay === undefined) throw rateLimitError(body, retryAfterNote(retryAfter, now()));
        logger?.warn("API rate limited, retrying", {
          path: logPath,
          delayMs: delay,
          retry: retries + 1,
        });
        await sleep(delay);
        retries += 1;
        waitedMs += delay;
        continue;
      }
      throw parseErrorResponse(response.status, body);
    }
  }

  return { request };
}

function parseBody<T>(response: Response, body: string, accept: Accept): T {
  if (accept !== "application/json") return body as T;
  if (body === "") return undefined as T;
  try {
    return JSON.parse(body) as T;
  } catch {
    // The body is never echoed: it may be a WAF page or other unexpected content.
    const type = response.headers.get("content-type") ?? "no content-type";
    throw new MeetingInsightsError({
      code: "HTTP_ERROR",
      status: response.status,
      description: `API response is not valid JSON (${type})`,
    });
  }
}

/** `note` (see retryAfterNote) says why no retry was made when Retry-After was over the cap. */
function rateLimitError(body: string, note: string): MeetingInsightsError {
  const parsed = parseErrorResponse(429, body);
  const known = parsed.code === "RATE_LIMIT_EXCEEDED";
  const fallback = note ? "API rate limit exceeded" : "API rate limit exceeded; retries exhausted";
  return new MeetingInsightsError({
    code: "RATE_LIMIT_EXCEEDED",
    status: 429,
    description: `${known ? parsed.description : fallback}${note}`,
    ...(known && parsed.requestId && { requestId: parsed.requestId }),
    ...(known && parsed.timestamp && { timestamp: parsed.timestamp }),
  });
}

function networkError(error: unknown, timeoutMs: number): MeetingInsightsError {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new MeetingInsightsError({
      code: "TIMEOUT",
      status: 0,
      description: `API request timed out after ${timeoutMs} ms`,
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
    description: `API host unreachable (network error: ${reason})`,
  });
}

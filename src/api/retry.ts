// HTTP 429 retry policy shared by the token manager and the API request core.

export const RATE_LIMIT_POLICY = {
  maxRetries: 3,
  /** Backoff per retry when the response has no usable Retry-After header. */
  backoffMs: [1000, 2000, 4000],
  /** A longer Retry-After is not waited for: the caller fails fast. */
  retryAfterCapMs: 30000,
  maxTotalWaitMs: 60000,
} as const;

/** Parses `Retry-After` (delta seconds or HTTP-date) into milliseconds from `now`. */
export function parseRetryAfter(
  header: string | null | undefined,
  now: number,
): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Only accept something that looks like an HTTP-date, so "-1" or "1.5" are not parsed as dates.
  if (!/[a-z]/i.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Suffix for a rate-limit error description when `Retry-After` is over the cap, so the caller
 * learns how long the server asked to wait and that no retry was made. Empty otherwise.
 */
export function retryAfterNote(header: string | null | undefined, now: number): string {
  const requested = parseRetryAfter(header, now);
  if (requested === undefined || requested <= RATE_LIMIT_POLICY.retryAfterCapMs) return "";
  const cap = RATE_LIMIT_POLICY.retryAfterCapMs / 1000;
  return ` (the server asked to wait ${Math.ceil(requested / 1000)} s, over the ${cap} s cap; not retried)`;
}

export interface RateLimitState {
  /** Retries already made. */
  retries: number;
  /** Total time already waited for this request. */
  waitedMs: number;
  /** Raw `Retry-After` header of the 429 response. */
  retryAfter: string | null | undefined;
  now: number;
}

/** Milliseconds to wait before the next retry, or `undefined` to give up. */
export function nextRateLimitDelay(state: RateLimitState): number | undefined {
  const { maxRetries, backoffMs, retryAfterCapMs, maxTotalWaitMs } = RATE_LIMIT_POLICY;
  if (state.retries >= maxRetries) return undefined;
  const requested = parseRetryAfter(state.retryAfter, state.now);
  if (requested !== undefined && requested > retryAfterCapMs) return undefined;
  const delay = requested ?? backoffMs[state.retries] ?? backoffMs[2];
  return state.waitedMs + delay > maxTotalWaitMs ? undefined : delay;
}

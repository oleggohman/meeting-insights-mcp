import { describe, expect, it } from "vitest";
import {
  RATE_LIMIT_POLICY,
  nextRateLimitDelay,
  parseRetryAfter,
  retryAfterNote,
} from "../../src/api/retry.js";

const NOW = Date.parse("2026-01-01T00:00:00Z");

describe("parseRetryAfter", () => {
  it("parses delta seconds", () => {
    expect(parseRetryAfter("0", NOW)).toBe(0);
    expect(parseRetryAfter("5", NOW)).toBe(5000);
    expect(parseRetryAfter(" 12 ", NOW)).toBe(12000);
  });

  it("parses an HTTP-date relative to now", () => {
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:07 GMT", NOW)).toBe(7000);
  });

  it("treats an HTTP-date in the past as zero", () => {
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", NOW)).toBe(0);
  });

  it("returns undefined for a missing or malformed header", () => {
    expect(parseRetryAfter(null, NOW)).toBeUndefined();
    expect(parseRetryAfter(undefined, NOW)).toBeUndefined();
    expect(parseRetryAfter("", NOW)).toBeUndefined();
    expect(parseRetryAfter("-1", NOW)).toBeUndefined();
    expect(parseRetryAfter("1.5", NOW)).toBeUndefined();
    expect(parseRetryAfter("soon", NOW)).toBeUndefined();
  });
});

describe("retryAfterNote", () => {
  it("is empty unless Retry-After is over the cap", () => {
    expect(retryAfterNote(null, NOW)).toBe("");
    expect(retryAfterNote("30", NOW)).toBe("");
    expect(retryAfterNote("soon", NOW)).toBe("");
  });

  it("names the requested wait in whole seconds", () => {
    expect(retryAfterNote("31", NOW)).toBe(
      " (the server asked to wait 31 s, over the 30 s cap; not retried)",
    );
    expect(retryAfterNote("Thu, 01 Jan 2026 00:01:00 GMT", NOW)).toContain("wait 60 s");
  });
});

describe("nextRateLimitDelay", () => {
  it("documents the policy", () => {
    expect(RATE_LIMIT_POLICY).toEqual({
      maxRetries: 3,
      backoffMs: [1000, 2000, 4000],
      retryAfterCapMs: 30000,
      maxTotalWaitMs: 60000,
    });
  });

  it("uses 1 s / 2 s / 4 s backoff without Retry-After, then gives up", () => {
    let waited = 0;
    const delays: (number | undefined)[] = [];
    for (let retries = 0; retries < 4; retries++) {
      const delay = nextRateLimitDelay({ retries, waitedMs: waited, retryAfter: null, now: NOW });
      delays.push(delay);
      waited += delay ?? 0;
    }
    expect(delays).toEqual([1000, 2000, 4000, undefined]);
  });

  it("honours Retry-After seconds and HTTP-date", () => {
    expect(nextRateLimitDelay({ retries: 0, waitedMs: 0, retryAfter: "3", now: NOW })).toBe(3000);
    expect(
      nextRateLimitDelay({
        retries: 1,
        waitedMs: 0,
        retryAfter: "Thu, 01 Jan 2026 00:00:10 GMT",
        now: NOW,
      }),
    ).toBe(10000);
  });

  it("accepts Retry-After exactly at the 30 s cap", () => {
    expect(nextRateLimitDelay({ retries: 0, waitedMs: 0, retryAfter: "30", now: NOW })).toBe(30000);
  });

  it("fails fast when Retry-After exceeds the 30 s cap", () => {
    expect(
      nextRateLimitDelay({ retries: 0, waitedMs: 0, retryAfter: "31", now: NOW }),
    ).toBeUndefined();
  });

  it("falls back to backoff for a malformed Retry-After", () => {
    expect(nextRateLimitDelay({ retries: 2, waitedMs: 0, retryAfter: "later", now: NOW })).toBe(
      4000,
    );
  });

  it("never lets the total wait exceed 60 s", () => {
    expect(nextRateLimitDelay({ retries: 1, waitedMs: 30000, retryAfter: "30", now: NOW })).toBe(
      30000,
    );
    expect(
      nextRateLimitDelay({ retries: 2, waitedMs: 60000, retryAfter: "1", now: NOW }),
    ).toBeUndefined();
    expect(
      nextRateLimitDelay({ retries: 2, waitedMs: 59000, retryAfter: null, now: NOW }),
    ).toBeUndefined();
  });

  it("gives up after 3 retries even with a short Retry-After", () => {
    expect(
      nextRateLimitDelay({ retries: 3, waitedMs: 0, retryAfter: "0", now: NOW }),
    ).toBeUndefined();
  });
});

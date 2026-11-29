import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { TokenManager, type TokenManagerOptions } from "../../src/auth/token-manager.js";
import type { Logger } from "../../src/logger.js";

const START = Date.parse("2026-01-01T00:00:00Z");
const SECRET = "test-secret-value";

function makeConfig(): TokenManagerOptions["config"] {
  const config = { clientId: "client-id-1", iamHost: "iam.example.com", timeoutMs: 5000 };
  Object.defineProperty(config, "clientSecret", { value: SECRET, enumerable: false });
  return config as TokenManagerOptions["config"];
}

function tokenResponse(token: string, expiresIn = 900): Response {
  return new Response(
    JSON.stringify({
      access_token: token,
      expires_in: expiresIn,
      token_type: "Bearer",
      refresh_token: "refresh-should-not-leak",
      id_token: "id-should-not-leak",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function rateLimited(retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: "rate_limited" }), {
    status: 429,
    headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
  });
}

function setup(responses: Array<Response | Error | (() => Promise<Response>)>) {
  let now = START;
  const sleeps: number[] = [];
  const queue = [...responses];
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    return next;
  });
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  });
  const lines: string[] = [];
  const logger: Logger = {
    debug: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    info: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    warn: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    error: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
  };
  const tokens = new TokenManager({
    config: makeConfig(),
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => now,
    sleep,
    logger,
  });
  return {
    tokens,
    fetch,
    sleeps,
    lines,
    advance: (ms: number) => (now += ms),
  };
}

async function catchError(promise: Promise<unknown>): Promise<MeetingInsightsError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MeetingInsightsError);
    return error as MeetingInsightsError;
  }
  throw new Error("expected a rejection");
}

describe("TokenManager request", () => {
  it("POSTs the client credentials form to https://{iam}/auth/api/v2/token", async () => {
    const { tokens, fetch } = setup([tokenResponse("tok-1")]);
    await expect(tokens.getToken()).resolves.toBe("tok-1");

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://iam.example.com/auth/api/v2/token");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(body)).toEqual({
      client_id: "client-id-1",
      client_secret: SECRET,
      grant_type: "client_credentials",
    });
  });

  it('sets redirect: "error" and a timeout signal', async () => {
    const { tokens, fetch } = setup([tokenResponse("tok-1")]);
    await tokens.getToken();
    const init = fetch.mock.calls[0]![1];
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("TokenManager caching", () => {
  it("caches the token while more than 120 s remain", async () => {
    const { tokens, fetch, advance } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    expect(await tokens.getToken()).toBe("tok-1");
    advance((900 - 121) * 1000);
    expect(await tokens.getToken()).toBe("tok-1");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refreshes when under 120 s remain", async () => {
    const { tokens, fetch, advance } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    expect(await tokens.getToken()).toBe("tok-1");
    advance((900 - 119) * 1000);
    expect(await tokens.getToken()).toBe("tok-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refreshes at exactly 120 s remaining", async () => {
    const { tokens, fetch, advance } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    await tokens.getToken();
    advance((900 - 120) * 1000);
    expect(await tokens.getToken()).toBe("tok-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shares one request between concurrent callers (single-flight)", async () => {
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => (release = resolve));
    const { tokens, fetch } = setup([() => pending, tokenResponse("tok-2")]);

    const calls = [tokens.getToken(), tokens.getToken(), tokens.getToken()];
    release(tokenResponse("tok-1"));
    expect(await Promise.all(calls)).toEqual(["tok-1", "tok-1", "tok-1"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("shares one failure between concurrent callers and retries on the next call", async () => {
    const { tokens, fetch } = setup([
      new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 }),
      tokenResponse("tok-2"),
    ]);
    const results = await Promise.allSettled([tokens.getToken(), tokens.getToken()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await tokens.getToken()).toBe("tok-2");
  });

  it("invalidate() forces a refresh", async () => {
    const { tokens, fetch } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    expect(await tokens.getToken()).toBe("tok-1");
    tokens.invalidate();
    expect(await tokens.getToken()).toBe("tok-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("TokenManager invalidate(failedToken)", () => {
  it("drops the cached token when it is the one that failed", async () => {
    const { tokens, fetch } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    await tokens.getToken();
    tokens.invalidate("tok-1");
    expect(await tokens.getToken()).toBe("tok-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a token that was refreshed after the failed one was issued", async () => {
    const { tokens, fetch } = setup([tokenResponse("tok-1"), tokenResponse("tok-2")]);
    await tokens.getToken();
    tokens.invalidate("tok-1");
    await tokens.getToken();
    // Late 401s of requests that still carried tok-1 must not discard tok-2.
    tokens.invalidate("tok-1");
    tokens.invalidate("tok-1");
    expect(await tokens.getToken()).toBe("tok-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("TokenManager status", () => {
  it("reports no token before the first request", () => {
    const { tokens } = setup([]);
    expect(tokens.status()).toEqual({ hasToken: false });
  });

  it("exposes expiry, never the token", async () => {
    const { tokens, advance } = setup([tokenResponse("tok-secret-value")]);
    await tokens.getToken();
    advance(100_000);
    const status = tokens.status();
    expect(status).toEqual({
      hasToken: true,
      expiresAt: new Date(START + 900_000).toISOString(),
      expiresInSeconds: 800,
    });
    expect(JSON.stringify(status)).not.toContain("tok-secret-value");
  });

  it("reports no token after invalidate()", async () => {
    const { tokens } = setup([tokenResponse("tok-1")]);
    await tokens.getToken();
    tokens.invalidate();
    expect(tokens.status()).toEqual({ hasToken: false });
  });

  it("reports zero seconds left for an expired token", async () => {
    const { tokens, advance } = setup([tokenResponse("tok-1")]);
    await tokens.getToken();
    advance(1_000_000);
    expect(tokens.status()).toMatchObject({ hasToken: true, expiresInSeconds: 0 });
  });

  it("never logs the token, refresh/id tokens or the secret", async () => {
    const { tokens, lines } = setup([rateLimited("1"), tokenResponse("tok-secret-value")]);
    await tokens.getToken();
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const value of ["tok-secret-value", "refresh-should-not-leak", "id-should-not-leak"]) {
      expect(all).not.toContain(value);
    }
    expect(all).not.toContain(SECRET);
  });
});

describe("TokenManager errors", () => {
  it("maps a 400 TokenErrorResponse to MeetingInsightsError", async () => {
    const { tokens } = setup([
      new Response(
        JSON.stringify({ error: "invalid_request", error_description: "grant_type missing" }),
        { status: 400 },
      ),
    ]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("INVALID_REQUEST");
    expect(err.status).toBe(400);
    expect(err.description).toContain("grant_type missing");
  });

  it("maps a 401 TokenErrorResponse to INVALID_CLIENT_CREDENTIALS", async () => {
    const { tokens } = setup([
      new Response(
        JSON.stringify({
          error: "invalid_client",
          messages: [{ logLevel: "Error", text: "Client authentication failed" }],
        }),
        { status: 401 },
      ),
    ]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("INVALID_CLIENT_CREDENTIALS");
    expect(err.status).toBe(401);
    expect(err.description).toContain("invalid_client");
    expect(err.description).not.toContain(SECRET);
  });

  it('maps an HTML 403 (WAF) to "token endpoint blocked or unreachable"', async () => {
    const { tokens } = setup([
      new Response("<html><body>Request blocked</body></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    ]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("TOKEN_ENDPOINT_BLOCKED");
    expect(err.status).toBe(403);
    expect(err.description).toContain("token endpoint blocked or unreachable");
    expect(err.description).not.toContain("<html>");
  });

  it("rejects a 2xx body without a usable access_token", async () => {
    const { tokens } = setup([
      new Response("<html>captive portal</html>", { status: 200 }),
      new Response(JSON.stringify({ access_token: "", expires_in: 900 }), { status: 200 }),
      new Response(JSON.stringify({ access_token: "tok", expires_in: "900" }), { status: 200 }),
    ]);
    for (let i = 0; i < 3; i++) {
      const err = await catchError(tokens.getToken());
      expect(err.code).toBe("TOKEN_ENDPOINT_BLOCKED");
      expect(err.description).toContain("unexpected token response");
      expect(err.description).not.toContain("captive");
    }
    expect(tokens.status()).toEqual({ hasToken: false });
  });

  // Raw JSON bodies: 1e400 parses to Infinity; it and 1e300 would make status() throw a RangeError.
  it.each(["0", "-5", "1e400", "-1e400", "1e300", "null"])(
    "rejects expires_in %s without caching or echoing the token",
    async (expiresIn) => {
      const { tokens, fetch } = setup([
        new Response(`{"access_token":"tok-bad-expiry","expires_in":${expiresIn}}`, {
          status: 200,
        }),
        tokenResponse("tok-good"),
      ]);
      const err = await catchError(tokens.getToken());
      expect(err.code).toBe("TOKEN_ENDPOINT_BLOCKED");
      expect(err.description).toContain("unexpected token response");
      expect(err.message).not.toContain("tok-bad-expiry");
      expect(tokens.status()).toEqual({ hasToken: false });
      // Nothing was cached, so the next call asks again and works.
      expect(await tokens.getToken()).toBe("tok-good");
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["tok\r\nx-injected: 1", "tok with space", "tok\u0000", "t\u00f6k"])(
    "rejects a malformed access_token %j without echoing it",
    async (token) => {
      const { tokens } = setup([
        new Response(JSON.stringify({ access_token: token, expires_in: 900 }), { status: 200 }),
      ]);
      const err = await catchError(tokens.getToken());
      expect(err.code).toBe("TOKEN_ENDPOINT_BLOCKED");
      expect(err.message).not.toContain(token);
      expect(tokens.status()).toEqual({ hasToken: false });
    },
  );

  it("keeps the server's explanation of a 2xx without a token, never the token", async () => {
    const body = {
      status: "Failure",
      messages: [{ text: "Application is disabled" }, { text: "Contact your admin" }],
      refresh_token: "refresh-should-not-leak",
    };
    const { tokens } = setup([new Response(JSON.stringify(body), { status: 200 })]);
    const err = await catchError(tokens.getToken());
    expect(err.status).toBe(200);
    expect(err.description).toBe(
      "Token request failed: Application is disabled; Contact your admin",
    );
    expect(err.message).not.toContain("refresh-should-not-leak");
  });

  it("names the requested wait when Retry-After is over the cap", async () => {
    const { tokens } = setup([rateLimited("120")]);
    const err = await catchError(tokens.getToken());
    expect(err.description).toContain("the server asked to wait 120 s, over the 30 s cap");
    expect(err.description).toContain("not retried");
  });

  it("maps a failure while reading the token response body", async () => {
    const broken = (error: Error) =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(error);
          },
        }),
        { status: 200 },
      );
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const reset = new TypeError("terminated", { cause: new Error("other side closed") });
    const { tokens } = setup([broken(timeout), broken(reset)]);
    const first = await catchError(tokens.getToken());
    expect(first.code).toBe("TIMEOUT");
    expect(first.description).toBe("token request timed out after 5000 ms");
    const second = await catchError(tokens.getToken());
    expect(second.code).toBe("NETWORK_ERROR");
    expect(second.description).toBe(
      "token endpoint blocked or unreachable (network error: other side closed)",
    );
  });

  it("never echoes the message of a network error without a cause", async () => {
    const { tokens } = setup([new TypeError(`bad header value ${SECRET}`)]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.message).not.toContain(SECRET);
  });

  it("retries a 429 with Retry-After, then succeeds", async () => {
    const { tokens, fetch, sleeps } = setup([rateLimited("2"), tokenResponse("tok-1")]);
    expect(await tokens.getToken()).toBe("tok-1");
    expect(sleeps).toEqual([2000]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries a 429 with 1 s / 2 s / 4 s backoff, max 3 retries, then RATE_LIMIT_EXCEEDED", async () => {
    const { tokens, fetch, sleeps } = setup([
      rateLimited(),
      rateLimited(),
      rateLimited(),
      rateLimited(),
      tokenResponse("never"),
    ]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(err.status).toBe(429);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("fails fast on a 429 whose Retry-After exceeds the 30 s cap", async () => {
    const { tokens, fetch, sleeps } = setup([rateLimited("120"), tokenResponse("never")]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(sleeps).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the total 429 wait within 60 s", async () => {
    const { tokens, sleeps } = setup([
      rateLimited("30"),
      rateLimited("30"),
      rateLimited("30"),
      tokenResponse("never"),
    ]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(sleeps).toEqual([30000, 30000]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60000);
  });

  it("maps a 429 with a non-OAuth body to RATE_LIMIT_EXCEEDED", async () => {
    const html = () => new Response("<html>slow down</html>", { status: 429 });
    const { tokens } = setup([html(), html(), html(), html()]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(err.description).not.toContain("<html>");
  });

  it("maps a timeout to a TIMEOUT error", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { tokens } = setup([timeout]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("TIMEOUT");
    expect(err.status).toBe(0);
    expect(err.description).toBe("token request timed out after 5000 ms");
  });

  it("maps a network failure (incl. a refused redirect) to NETWORK_ERROR", async () => {
    const failure = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    const { tokens } = setup([failure]);
    const err = await catchError(tokens.getToken());
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.status).toBe(0);
    expect(err.description).toBe(
      "token endpoint blocked or unreachable (network error: unexpected redirect)",
    );
  });

  it("does not cache anything after a failure", async () => {
    const { tokens } = setup([new TypeError("fetch failed"), tokenResponse("tok-1")]);
    await catchError(tokens.getToken());
    expect(tokens.status()).toEqual({ hasToken: false });
    expect(await tokens.getToken()).toBe("tok-1");
  });
});

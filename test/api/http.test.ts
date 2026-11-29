import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { apiPath, createHttp, type HttpOptions } from "../../src/api/http.js";
import { TokenManager, type TokenManagerOptions } from "../../src/auth/token-manager.js";
import type { Logger } from "../../src/logger.js";

const START = Date.parse("2026-01-01T00:00:00Z");
const BASE = "https://api.example.com/api/integration/v1";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function apiError(status: number, code: string, description = "failed"): Response {
  return json(
    { error: { code, description, request_id: "req_1", timestamp: "2026-01-01T00:00:00Z" } },
    status,
  );
}

function rateLimited(retryAfter?: string): Response {
  return new Response(
    JSON.stringify({ error: { code: "RATE_LIMIT_EXCEEDED", description: "Too many requests" } }),
    { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } },
  );
}

function setup(responses: Array<Response | Error>, tokenValues = ["tok-1", "tok-2", "tok-3"]) {
  let now = START;
  const sleeps: number[] = [];
  const queue = [...responses];
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  });
  const issued = [...tokenValues];
  let current: string | undefined;
  const tokens = {
    getToken: vi.fn(async () => (current ??= issued.shift() ?? "tok-x")),
    invalidate: vi.fn(() => {
      current = undefined;
    }),
  };
  const lines: string[] = [];
  const logger: Logger = {
    debug: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    info: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    warn: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    error: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
  };
  const options: HttpOptions = {
    config: { host: "api.example.com", timeoutMs: 5000 },
    tokens,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => now,
    sleep,
    logger,
  };
  return { http: createHttp(options), fetch, tokens, sleeps, lines };
}

function call(fetch: ReturnType<typeof setup>["fetch"], index = 0) {
  const [url, init] = fetch.mock.calls[index]!;
  return { url: String(url), init: init!, headers: new Headers(init!.headers) };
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

describe("createHttp request", () => {
  it("builds the URL on the configured host with the query string", async () => {
    const { http, fetch } = setup([json({ ok: true })]);
    await http.request("/recordings", { limit: 1, ownersUpns: ["a@example.com", "b@example.com"] });
    expect(call(fetch).url).toBe(
      `${BASE}/recordings?limit=1&ownersUpns=a%40example.com&ownersUpns=b%40example.com`,
    );
  });

  it("works without a query", async () => {
    const { http, fetch } = setup([json({ ok: true })]);
    await http.request("/recordings");
    expect(call(fetch).url).toBe(`${BASE}/recordings`);
  });

  it("sends the Bearer header with GET, redirect: error and a timeout signal", async () => {
    const { http, fetch } = setup([json({ ok: true })]);
    await http.request("/recordings");
    const { init, headers, url } = call(fetch);
    expect(new URL(url).host).toBe("api.example.com");
    expect(headers.get("authorization")).toBe("Bearer tok-1");
    expect(headers.get("accept")).toBe("application/json");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects paths that do not start with a slash, so the host cannot change", async () => {
    const { http, fetch } = setup([json({})]);
    await expect(http.request("@evil.example.org/x")).rejects.toThrow(/path/);
    await expect(http.request("")).rejects.toThrow(/path/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("parses JSON bodies", async () => {
    const { http } = setup([json({ recordings: [{ id: "r1" }] })]);
    await expect(http.request("/recordings")).resolves.toEqual({ recordings: [{ id: "r1" }] });
  });

  it("returns text/vtt as a string", async () => {
    const vtt = "WEBVTT\n\n00:00.000 --> 00:01.000\n<v Alice>Hello\n";
    const { http, fetch } = setup([
      new Response(vtt, { status: 200, headers: { "content-type": "text/vtt" } }),
    ]);
    const body = await http.request<string>(
      "/recordings/r1/transcript",
      {},
      { accept: "text/vtt" },
    );
    expect(body).toBe(vtt);
    expect(call(fetch).headers.get("accept")).toBe("text/vtt");
  });

  it("statusOnly returns the status and cancels the body without reading it", async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      // Finite, so a regression that reads the whole body fails instead of running out of memory.
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(new TextEncoder().encode("WEBVTT secret meeting content\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { http, fetch } = setup([
      new Response(stream, { status: 200, headers: { "content-type": "text/vtt" } }),
    ]);
    const status = await http.request<number>(
      "/recordings/r1/transcript",
      {},
      { accept: "text/vtt", statusOnly: true },
    );
    expect(status).toBe(200);
    expect(cancelled).toBe(true);
    // Only the stream's initial pre-fill may have happened; the body was never consumed.
    expect(pulled).toBeLessThanOrEqual(1);
    expect(call(fetch).headers.get("accept")).toBe("text/vtt");
  });

  it("statusOnly works for a 2xx response without a body", async () => {
    const { http } = setup([new Response(null, { status: 204 })]);
    await expect(http.request("/x", {}, { statusOnly: true })).resolves.toBe(204);
  });

  it("statusOnly still maps non-2xx responses to MeetingInsightsError", async () => {
    const { http } = setup([apiError(403, "INSUFFICIENT_PERMISSIONS", "missing scope")]);
    const error = await catchError(
      http.request("/recordings/r1/transcript", {}, { accept: "text/vtt", statusOnly: true }),
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe("INSUFFICIENT_PERMISSIONS");
  });

  it("statusOnly keeps the 401 refresh-and-retry behaviour", async () => {
    const { http, tokens } = setup([
      apiError(401, "INVALID_CLIENT_CREDENTIALS"),
      new Response("WEBVTT", { status: 200, headers: { "content-type": "text/vtt" } }),
    ]);
    await expect(http.request("/x", {}, { accept: "text/vtt", statusOnly: true })).resolves.toBe(
      200,
    );
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
  });

  it("returns undefined for an empty 2xx JSON body", async () => {
    const { http } = setup([new Response(null, { status: 204 })]);
    await expect(http.request("/recordings")).resolves.toBeUndefined();
  });

  it("fails clearly when a JSON response is not JSON (body not echoed)", async () => {
    const { http } = setup([
      new Response("<html>secret page</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    ]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("HTTP_ERROR");
    expect(error.status).toBe(200);
    expect(error.description).toContain("not valid JSON");
    expect(error.description).toContain("text/html");
    expect(error.description).not.toContain("secret page");
  });

  it("on 401 invalidates the token and retries once with a fresh token", async () => {
    const { http, fetch, tokens } = setup([
      apiError(401, "INVALID_CLIENT_CREDENTIALS"),
      json({ ok: true }),
    ]);
    await expect(http.request("/recordings")).resolves.toEqual({ ok: true });
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(call(fetch, 0).headers.get("authorization")).toBe("Bearer tok-1");
    expect(call(fetch, 1).headers.get("authorization")).toBe("Bearer tok-2");
  });

  it("a second 401 is an error (no further retry)", async () => {
    const { http, fetch, tokens } = setup([
      apiError(401, "INVALID_CLIENT_CREDENTIALS", "bad token"),
      apiError(401, "INVALID_CLIENT_CREDENTIALS", "still bad"),
    ]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("INVALID_CLIENT_CREDENTIALS");
    expect(error.status).toBe(401);
    expect(error.description).toBe("still bad");
    expect(error.requestId).toBe("req_1");
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("maps 403 and 404 ErrorResponse bodies", async () => {
    const { http } = setup([
      apiError(403, "INSUFFICIENT_PERMISSIONS", "Missing scope"),
      apiError(404, "RESOURCE_NOT_FOUND", "No such recording"),
    ]);
    const forbidden = await catchError(http.request("/recordings"));
    expect(forbidden.code).toBe("INSUFFICIENT_PERMISSIONS");
    expect(forbidden.status).toBe(403);
    const missing = await catchError(http.request("/recordings/x"));
    expect(missing.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("propagates token errors without calling the API", async () => {
    const { http, fetch, tokens } = setup([]);
    tokens.getToken.mockRejectedValueOnce(
      new MeetingInsightsError({ code: "TOKEN_ENDPOINT_BLOCKED", status: 403, description: "x" }),
    );
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("TOKEN_ENDPOINT_BLOCKED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("late 401s of concurrent requests cost one token refresh, not one each", async () => {
    // Requests sent with the revoked tok-1 answer 401 one after the other, each only when released.
    const release: Array<() => void> = [];
    let issued = 0;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/auth/api/v2/token")) {
        issued += 1;
        return json({ access_token: `tok-${issued}`, expires_in: 900 });
      }
      if (new Headers(init!.headers).get("authorization") !== "Bearer tok-1") {
        return json({ ok: true });
      }
      await new Promise<void>((resolve) => release.push(resolve));
      return apiError(401, "INVALID_CLIENT_CREDENTIALS");
    });
    const config = { clientId: "id", iamHost: "iam.example.com", timeoutMs: 5000 };
    Object.defineProperty(config, "clientSecret", { value: "secret-placeholder" });
    const typedFetch = fetch as unknown as typeof globalThis.fetch;
    const tokens = new TokenManager({
      config: config as TokenManagerOptions["config"],
      fetch: typedFetch,
      now: () => START,
    });
    const http = createHttp({
      config: { host: "api.example.com", timeoutMs: 5000 },
      tokens,
      fetch: typedFetch,
    });

    const requests = Array.from({ length: 5 }, () => http.request("/recordings"));
    await vi.waitFor(() => expect(release).toHaveLength(5));
    for (const [i, answer] of release.entries()) {
      answer();
      // Each request finishes (refresh + retry) before the next late 401 arrives.
      await expect(requests[i]).resolves.toEqual({ ok: true });
    }
    expect(issued).toBe(2);
  });

  it("a late 401 invalidates only the token that failed", async () => {
    const { http, tokens } = setup([apiError(401, "INVALID_CLIENT_CREDENTIALS"), json({ ok: 1 })]);
    await http.request("/recordings");
    expect(tokens.invalidate).toHaveBeenCalledWith("tok-1");
  });

  it("never logs a UPN path parameter", async () => {
    const { http, lines } = setup([rateLimited("1"), apiError(401, "X"), json({ ok: true })]);
    await http.request("/recordings/insights/user/a%40example.com");
    const all = lines.join("\n");
    expect(all).not.toContain("example.com");
    expect(all).toContain("/recordings/insights/user/{upn}");
  });

  it("never logs the bearer token or the query", async () => {
    const { http, lines } = setup([rateLimited("1"), json({ ok: true })]);
    await http.request("/recordings/user/a%40example.com", { from: "2026-01-01" });
    const all = lines.join("\n");
    expect(all).not.toContain("tok-1");
    expect(all).not.toContain("2026-01-01");
  });
});

describe("createHttp retries and timeouts", () => {
  it("429 with Retry-After seconds waits that long, then succeeds", async () => {
    const { http, sleeps } = setup([rateLimited("2"), json({ ok: true })]);
    await expect(http.request("/recordings")).resolves.toEqual({ ok: true });
    expect(sleeps).toEqual([2000]);
  });

  it("429 with Retry-After HTTP-date waits until that date", async () => {
    const date = new Date(START + 5000).toUTCString();
    const { http, sleeps } = setup([rateLimited(date), json({ ok: true })]);
    await expect(http.request("/recordings")).resolves.toEqual({ ok: true });
    expect(sleeps).toEqual([5000]);
  });

  it("429 with Retry-After over the 30 s cap fails fast with RATE_LIMIT_EXCEEDED", async () => {
    const { http, sleeps, fetch } = setup([rateLimited("31")]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(error.status).toBe(429);
    expect(sleeps).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("429 over the Retry-After cap names the requested wait and that it was not retried", async () => {
    const { http } = setup([rateLimited("120")]);
    const error = await catchError(http.request("/recordings"));
    expect(error.description).toBe(
      "Too many requests (the server asked to wait 120 s, over the 30 s cap; not retried)",
    );
    const { http: plain } = setup([rateLimited(), rateLimited(), rateLimited(), rateLimited()]);
    expect((await catchError(plain.request("/recordings"))).description).toBe("Too many requests");
  });

  it("429 without the header backs off 1/2/4 s, max 3 retries, then fails", async () => {
    const { http, sleeps, fetch } = setup([
      rateLimited(),
      rateLimited(),
      rateLimited(),
      rateLimited(),
    ]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("429 total wait never exceeds 60 s", async () => {
    const { http, sleeps } = setup([rateLimited("30"), rateLimited("30"), rateLimited("30")]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(sleeps).toEqual([30000, 30000]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60000);
  });

  it("a 429 without an ErrorResponse body still yields RATE_LIMIT_EXCEEDED", async () => {
    const { http } = setup([
      new Response("<html>slow down</html>", { status: 429, headers: { "retry-after": "99" } }),
    ]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(error.description).not.toContain("slow down");
  });

  it("401 then 429 then success: both retry paths compose", async () => {
    const { http, fetch, sleeps } = setup([
      apiError(401, "INVALID_CLIENT_CREDENTIALS"),
      rateLimited("1"),
      json({ ok: true }),
    ]);
    await expect(http.request("/recordings")).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1000]);
  });

  it("500 maps to INTERNAL_SERVER_ERROR without retrying", async () => {
    const { http, fetch } = setup([apiError(500, "INTERNAL_SERVER_ERROR", "boom")]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a 500 with a non-JSON body still maps to INTERNAL_SERVER_ERROR", async () => {
    const { http } = setup([new Response("Internal error page", { status: 500 })]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.description).not.toContain("error page");
  });

  it("maps a timeout to a clear TIMEOUT error", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { http } = setup([timeout]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("TIMEOUT");
    expect(error.status).toBe(0);
    expect(error.description).toBe("API request timed out after 5000 ms");
  });

  it("times out for real through AbortSignal.timeout (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
          }),
      );
      const http = createHttp({
        config: { host: "api.example.com", timeoutMs: 50 },
        tokens: { getToken: async () => "tok", invalidate: () => undefined },
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
      const pending = catchError(http.request("/recordings"));
      await vi.advanceTimersByTimeAsync(60);
      const error = await pending;
      expect(error.code).toBe("TIMEOUT");
    } finally {
      vi.useRealTimers();
    }
  });

  /** A response whose body stream fails after the headers arrived. */
  function brokenBody(error: Error, status = 200): Response {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }

  it("maps a timeout while reading the body to TIMEOUT", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    for (const status of [200, 500]) {
      const { http } = setup([brokenBody(timeout, status)]);
      const error = await catchError(http.request("/recordings"));
      expect(error.code).toBe("TIMEOUT");
      expect(error.description).toBe("API request timed out after 5000 ms");
    }
  });

  it("maps a connection reset while reading the body to NETWORK_ERROR", async () => {
    const reset = new TypeError("terminated", { cause: new Error("other side closed") });
    const { http } = setup([brokenBody(reset)]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.status).toBe(0);
    expect(error.description).toBe("API host unreachable (network error: other side closed)");
  });

  it("never echoes the message of an error without a cause (it may quote the bearer)", async () => {
    const failure = new TypeError('Headers.append: "Bearer tok-1" is an invalid header value.');
    const { http } = setup([failure]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.message).not.toContain("tok-1");
    expect(error.description).toBe("API host unreachable (network error: TypeError)");
  });

  it("maps a network failure (incl. a refused redirect) to NETWORK_ERROR", async () => {
    const failure = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    const { http } = setup([failure]);
    const error = await catchError(http.request("/recordings"));
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.status).toBe(0);
    expect(error.description).toBe("API host unreachable (network error: unexpected redirect)");
  });
});

describe("apiPath", () => {
  it("encodes each interpolated segment, including @ and + in a UPN", () => {
    expect(apiPath`/recordings/user/${"first.last+tag@example.com"}`).toBe(
      "/recordings/user/first.last%2Btag%40example.com",
    );
  });

  it("encodes slashes, ? and # so a value cannot add path segments or a query", () => {
    expect(apiPath`/recordings/${"a/b?c#d"}/insights/${"x y"}`).toBe(
      "/recordings/a%2Fb%3Fc%23d/insights/x%20y",
    );
  });

  it("rejects empty, '.' and '..' segments", () => {
    expect(() => apiPath`/recordings/${""}`).toThrow(/path parameter/);
    expect(() => apiPath`/recordings/${"."}`).toThrow(/path parameter/);
    expect(() => apiPath`/recordings/${".."}/insights`).toThrow(/path parameter/);
  });

  it("returns the literal path when there is nothing to interpolate", () => {
    expect(apiPath`/recordings/insights`).toBe("/recordings/insights");
  });
});

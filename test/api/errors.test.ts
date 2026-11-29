import { describe, expect, it } from "vitest";
import {
  ERROR_CODES,
  MeetingInsightsError,
  parseErrorResponse,
  parseTokenError,
  toToolError,
} from "../../src/api/errors.js";

const STATUS_BY_CODE = {
  INVALID_REQUEST: 400,
  INVALID_CLIENT_CREDENTIALS: 401,
  INSUFFICIENT_PERMISSIONS: 403,
  RESOURCE_NOT_FOUND: 404,
  RATE_LIMIT_EXCEEDED: 429,
  INTERNAL_SERVER_ERROR: 500,
} as const;

function errorBody(code: string, description = "Something went wrong"): string {
  return JSON.stringify({
    error: {
      code,
      description,
      request_id: "req_1234567890abcdef",
      timestamp: "2025-11-06T10:30:00Z",
    },
  });
}

describe("parseErrorResponse", () => {
  it("knows the 6 spec error codes", () => {
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(STATUS_BY_CODE).sort());
  });

  it.each(Object.entries(STATUS_BY_CODE))("parses %s (HTTP %i)", (code, status) => {
    const err = parseErrorResponse(status, errorBody(code, `desc for ${code}`));
    expect(err).toBeInstanceOf(MeetingInsightsError);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
    expect(err.description).toBe(`desc for ${code}`);
    expect(err.requestId).toBe("req_1234567890abcdef");
    expect(err.timestamp).toBe("2025-11-06T10:30:00Z");
    expect(err.message).toContain(code);
    expect(err.name).toBe("MeetingInsightsError");
  });

  it("keeps an unknown code string as given", () => {
    const err = parseErrorResponse(418, errorBody("TEAPOT", "short and stout"));
    expect(err.code).toBe("TEAPOT");
    expect(err.description).toBe("short and stout");
  });

  it("falls back to a status-derived code when the code is missing", () => {
    const err = parseErrorResponse(404, JSON.stringify({ error: { description: "nope" } }));
    expect(err.code).toBe("RESOURCE_NOT_FOUND");
    expect(err.description).toBe("nope");
    expect(err.requestId).toBeUndefined();
  });

  it("handles JSON that is not an ErrorResponse", () => {
    const err = parseErrorResponse(500, JSON.stringify({ message: "x" }));
    expect(err.code).toBe("INTERNAL_SERVER_ERROR");
    expect(err.status).toBe(500);
    expect(err.description).toMatch(/HTTP 500/);
  });

  it.each([
    ["empty body", ""],
    ["non-JSON text", "Bad Gateway"],
    ["HTML body", "<html><body><h1>403 Forbidden</h1></body></html>"],
    ["JSON null", "null"],
    ["JSON array", "[1,2]"],
  ])("handles %s without leaking the body", (_label, body) => {
    const err = parseErrorResponse(403, body);
    expect(err.code).toBe("INSUFFICIENT_PERMISSIONS");
    expect(err.status).toBe(403);
    expect(err.description).toMatch(/HTTP 403/);
    expect(err.description).not.toContain("<html>");
  });

  it("uses HTTP_ERROR for unmapped statuses with no code", () => {
    const err = parseErrorResponse(502, "<html>bad gateway</html>");
    expect(err.code).toBe("HTTP_ERROR");
    expect(err.status).toBe(502);
  });
});

describe("parseTokenError", () => {
  it("parses an OAuth TokenErrorResponse", () => {
    const body = JSON.stringify({
      error: "invalid_client",
      error_description: "Client authentication failed",
      status: "Unauthorized",
    });
    const err = parseTokenError(401, body);
    expect(err).toBeInstanceOf(MeetingInsightsError);
    expect(err.code).toBe("INVALID_CLIENT_CREDENTIALS");
    expect(err.status).toBe(401);
    expect(err.description).toContain("invalid_client");
    expect(err.description).toContain("Client authentication failed");
  });

  it("uses messages[].text when error_description is absent", () => {
    const body = JSON.stringify({
      error: "invalid_request",
      messages: [{ logLevel: "Error", text: "grant_type is missing" }],
    });
    const err = parseTokenError(400, body);
    expect(err.code).toBe("INVALID_REQUEST");
    expect(err.description).toContain("invalid_request");
    expect(err.description).toContain("grant_type is missing");
  });

  it("maps a token 429 to RATE_LIMIT_EXCEEDED", () => {
    const err = parseTokenError(429, JSON.stringify({ error: "too_many_requests" }));
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it.each([
    ["HTML WAF page", 403, "<html><body>Request blocked</body></html>"],
    ["empty body", 503, ""],
    ["JSON without OAuth fields", 403, JSON.stringify({ foo: 1 })],
  ])("reports %s as blocked or unreachable", (_label, status, body) => {
    const err = parseTokenError(status, body);
    expect(err.code).toBe("TOKEN_ENDPOINT_BLOCKED");
    expect(err.status).toBe(status);
    expect(err.description).toMatch(/token endpoint blocked or unreachable/);
    expect(err.description).toContain(`HTTP ${status}`);
    expect(err.description).not.toContain("<html>");
  });
});

describe("toToolError", () => {
  const err = new MeetingInsightsError({
    code: "INSUFFICIENT_PERMISSIONS",
    status: 403,
    description: "Missing scope",
    requestId: "req_abc",
  });

  it("includes code, status, description and request_id", () => {
    const text = toToolError(err);
    expect(text).toContain("INSUFFICIENT_PERMISSIONS");
    expect(text).toContain("HTTP 403");
    expect(text).toContain("Missing scope");
    expect(text).toContain("request_id: req_abc");
    expect(text).not.toContain("Required scopes");
  });

  it("lists the required scopes on a 403", () => {
    const text = toToolError(err, ["extapi/metadata/r", "extapi/insights/r"]);
    expect(text).toContain("Required scopes: extapi/metadata/r, extapi/insights/r");
  });

  it("omits scopes on non-403 errors and request_id when absent", () => {
    const notFound = new MeetingInsightsError({
      code: "RESOURCE_NOT_FOUND",
      status: 404,
      description: "No such recording",
    });
    const text = toToolError(notFound, ["extapi/metadata/r"]);
    expect(text).toContain("RESOURCE_NOT_FOUND");
    expect(text).not.toContain("Required scopes");
    expect(text).not.toContain("request_id");
  });

  it("omits the HTTP status for TIMEOUT and NETWORK_ERROR (status 0)", () => {
    const timeout = new MeetingInsightsError({
      code: "TIMEOUT",
      status: 0,
      description: "API request timed out after 5000 ms",
    });
    const network = new MeetingInsightsError({
      code: "NETWORK_ERROR",
      status: 0,
      description: "API host unreachable (network error: getaddrinfo ENOTFOUND)",
    });
    expect(toToolError(timeout)).toBe("TIMEOUT: API request timed out after 5000 ms");
    expect(toToolError(network)).toBe(
      "NETWORK_ERROR: API host unreachable (network error: getaddrinfo ENOTFOUND)",
    );
    expect(toToolError(network)).not.toContain("HTTP");
  });

  it("formats plain errors and non-error values", () => {
    expect(toToolError(new Error("network down"))).toContain("network down");
    expect(toToolError("weird")).toContain("weird");
  });
});

// Error model: maps API ErrorResponse and token TokenErrorResponse bodies to MeetingInsightsError.

/** `ErrorCode` enum from the spec. */
export const ERROR_CODES = [
  "INVALID_REQUEST",
  "INVALID_CLIENT_CREDENTIALS",
  "INSUFFICIENT_PERMISSIONS",
  "RESOURCE_NOT_FOUND",
  "RATE_LIMIT_EXCEEDED",
  "INTERNAL_SERVER_ERROR",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Local codes for failures the API itself does not describe. */
export type LocalErrorCode =
  "HTTP_ERROR" | "TOKEN_ENDPOINT_BLOCKED" | "TIMEOUT" | "NETWORK_ERROR" | "NOT_PERMITTED";

export interface MeetingInsightsErrorInit {
  /** Spec code, local code, or any other code string the server returned. */
  code: ErrorCode | LocalErrorCode | (string & {});
  status: number;
  description: string;
  requestId?: string;
  timestamp?: string;
}

export class MeetingInsightsError extends Error {
  override readonly name = "MeetingInsightsError";
  readonly code: string;
  readonly status: number;
  readonly description: string;
  readonly requestId?: string;
  readonly timestamp?: string;

  constructor(init: MeetingInsightsErrorInit) {
    super(`${init.code} (HTTP ${init.status}): ${init.description}`);
    this.code = init.code;
    this.status = init.status;
    this.description = init.description;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.timestamp !== undefined) this.timestamp = init.timestamp;
  }
}

const CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: "INVALID_REQUEST",
  401: "INVALID_CLIENT_CREDENTIALS",
  403: "INSUFFICIENT_PERMISSIONS",
  404: "RESOURCE_NOT_FOUND",
  429: "RATE_LIMIT_EXCEEDED",
  500: "INTERNAL_SERVER_ERROR",
};

function codeForStatus(status: number): ErrorCode | LocalErrorCode {
  return CODE_BY_STATUS[status] ?? "HTTP_ERROR";
}

function parseObject(body: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Parses a non-2xx API body (`ErrorResponse`). Bodies that do not match are never echoed. */
export function parseErrorResponse(status: number, body: string): MeetingInsightsError {
  const parsed = parseObject(body)?.error;
  const error =
    parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  const requestId = str(error?.request_id);
  const timestamp = str(error?.timestamp);
  return new MeetingInsightsError({
    code: str(error?.code) ?? codeForStatus(status),
    status,
    description: str(error?.description) ?? `HTTP ${status} with no error details`,
    ...(requestId && { requestId }),
    ...(timestamp && { timestamp }),
  });
}

/** Parses a non-2xx token endpoint body (`TokenErrorResponse`, OAuth style). */
export function parseTokenError(status: number, body: string): MeetingInsightsError {
  const parsed = parseObject(body);
  const oauthError = str(parsed?.error);
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const texts = messages
    .map((m: unknown) => (m && typeof m === "object" ? str((m as { text?: unknown }).text) : ""))
    .filter((t): t is string => !!t);
  const detail = str(parsed?.error_description) ?? (texts.length ? texts.join("; ") : undefined);
  if (!oauthError && !detail) {
    // Typically a WAF HTML page or a proxy error, not the IAM service itself.
    return new MeetingInsightsError({
      code: "TOKEN_ENDPOINT_BLOCKED",
      status,
      description: `token endpoint blocked or unreachable (HTTP ${status}, unexpected response body)`,
    });
  }
  return new MeetingInsightsError({
    code: codeForStatus(status),
    status,
    description: `Token request failed: ${[oauthError, detail].filter(Boolean).join(": ")}`,
  });
}

/** Renders an error as tool error text; scopes are listed only for a 403. */
export function toToolError(error: unknown, requiredScopes: readonly string[] = []): string {
  if (!(error instanceof MeetingInsightsError)) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
  // Status 0 means no HTTP response at all (timeout, network failure): "(HTTP 0)" is noise.
  const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
  const lines = [`${error.code}${status}: ${error.description}`];
  if (error.requestId) lines.push(`request_id: ${error.requestId}`);
  if (error.status === 403 && requiredScopes.length) {
    lines.push(`Required scopes: ${requiredScopes.join(", ")}`);
  }
  return lines.join("\n");
}

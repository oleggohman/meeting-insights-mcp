// MCP tool result helpers: one JSON text content block, errors as isError results.
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { toToolError } from "../api/errors.js";

/** Every tool only reads data from a remote API. */
export const READ_ONLY_ANNOTATIONS: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };

/**
 * Tool input schema that rejects unknown arguments, so a mistaken name (e.g. `limit` on a log
 * tool) is a validation error instead of being silently dropped.
 */
export function strictInput<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape);
}

/**
 * Success: the value as compact JSON in a single text block (no structuredContent). An empty
 * 2xx body (undefined) is rendered as `null`, so the block always carries text.
 */
export function toolResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null) }] };
}

/** Failure: the error rendered by `toToolError`; scopes are listed for a 403. */
export function toolError(error: unknown, requiredScopes: readonly string[] = []): CallToolResult {
  return { content: [{ type: "text", text: toToolError(error, requiredScopes) }], isError: true };
}

/** Missing or invalid configuration: names every offending variable. */
export function configError(errors: readonly string[]): CallToolResult {
  return {
    content: [{ type: "text", text: `Configuration error: ${errors.join("; ")}` }],
    isError: true,
  };
}

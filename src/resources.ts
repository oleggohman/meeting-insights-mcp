// MCP resources (scheme meeting-insights://): read-only views of one recording, plus a
// fail-soft list of the recent recordings. Thin adapters over the API client.
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Variables } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import {
  ErrorCode,
  McpError,
  type ListResourcesResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { MeetingInsightsError, toToolError } from "./api/errors.js";
import type { MeetingInsightsApi, ServerDeps } from "./server.js";
import { SCOPES } from "./tools/connection.js";

export const RESOURCE_BASE = "meeting-insights://recordings";

/** MCP spec error code for "resource not found". */
const RESOURCE_NOT_FOUND = -32002;

const JSON_MIME = "application/json";
const VTT_MIME = "text/vtt";
const LIST_LIMIT = 20;
const LIST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type Api = Pick<
  MeetingInsightsApi,
  | "listRecordings"
  | "getRecording"
  | "getRecordingWithInsights"
  | "getInsightContent"
  | "getTemplateContent"
  | "getTranscript"
>;

/** One URI template variable, percent-decoded (the client's apiPath re-encodes it). */
function variable(variables: Variables, name: string): string {
  const raw = variables[name];
  const value = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  try {
    return decodeURIComponent(value);
  } catch {
    throw new McpError(ErrorCode.InvalidParams, `invalid percent-encoding in ${name}`);
  }
}

/** API errors keep their code and request_id; a 404 maps to the MCP "not found" code. */
function toMcpError(error: unknown, scopes: readonly string[]): McpError {
  if (error instanceof McpError) return error;
  const code =
    error instanceof MeetingInsightsError && error.status === 404
      ? RESOURCE_NOT_FOUND
      : ErrorCode.InternalError;
  return new McpError(code, toToolError(error, scopes));
}

/** Recent recording name: subject + start time. */
function displayName(subject: unknown, startTime: unknown): string {
  const title = typeof subject === "string" && subject.trim() ? subject : "(no subject)";
  return typeof startTime === "string" && startTime ? `${title} (${startTime})` : title;
}

export function registerResources(server: McpServer, deps: ServerDeps): void {
  const { config, logger } = deps;
  const now = deps.now ?? Date.now;
  const api: Api | undefined = config.ok ? deps.api : undefined;
  const configMessage = config.ok ? "" : `Configuration error: ${config.errors.join("; ")}`;

  /** Read handler wrapper: config check, variable decoding errors and API error mapping. */
  const read =
    (
      mimeType: string,
      scopes: readonly string[],
      fetch: (api: Api, variables: Variables) => Promise<unknown>,
    ) =>
    async (uri: URL, variables: Variables): Promise<ReadResourceResult> => {
      if (!api) throw new McpError(ErrorCode.InternalError, configMessage);
      try {
        const value = await fetch(api, variables);
        // An empty 2xx body (undefined) is rendered as `null`, so the block always carries text.
        const text = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
        return { contents: [{ uri: uri.href, mimeType, text }] };
      } catch (error) {
        logger.debug("resource read failed", error);
        throw toMcpError(error, scopes);
      }
    };

  // Fail-soft: listing must never break resources/list for the client.
  const list = async (): Promise<ListResourcesResult> => {
    if (!api) {
      logger.warn(`resources/list: recent recordings unavailable. ${configMessage}`);
      return { resources: [] };
    }
    try {
      const page = await api.listRecordings({
        from: new Date(now() - LIST_WINDOW_MS).toISOString(),
        limit: LIST_LIMIT,
        sortBy: "startTime",
        sortDirection: -1,
      });
      const resources = (page.recordings ?? [])
        .filter((r) => typeof r.id === "string" && r.id !== "")
        .slice(0, LIST_LIMIT)
        .map((r) => {
          const uri = `${RESOURCE_BASE}/${encodeURIComponent(r.id as string)}`;
          const name = displayName(r.subject, r.startTime);
          // Own title and description: the SDK would otherwise copy the template's to every entry.
          return {
            uri,
            name,
            title: name,
            description: `Metadata of this recording. Insights: ${uri}/insights; transcript: ${uri}/transcript.`,
            mimeType: JSON_MIME,
          };
        });
      return { resources };
    } catch (error) {
      // Only the error code/status: never meeting content.
      const detail =
        error instanceof MeetingInsightsError
          ? { code: error.code, status: error.status, requestId: error.requestId }
          : { error: error instanceof Error ? error.name : typeof error };
      logger.warn("resources/list: recent recordings unavailable", detail);
      return { resources: [] };
    }
  };

  const metadata = [SCOPES.metadata] as const;
  const withInsights = [SCOPES.metadata, SCOPES.insights] as const;
  const insights = [SCOPES.insights] as const;
  const vtt = [SCOPES.vtt] as const;

  server.registerResource(
    "recording",
    new ResourceTemplate(`${RESOURCE_BASE}/{id}`, { list }),
    {
      title: "Recording metadata",
      description: "One recording's metadata (GET /recordings/{id}). Lists recent recordings.",
      mimeType: JSON_MIME,
    },
    read(JSON_MIME, metadata, (a, v) => a.getRecording(variable(v, "id"))),
  );

  server.registerResource(
    "recording-insights",
    new ResourceTemplate(`${RESOURCE_BASE}/{id}/insights`, { list: undefined }),
    {
      title: "Recording insights",
      description: "One recording with its insights (GET /recordings/{id}/insights).",
      mimeType: JSON_MIME,
    },
    read(JSON_MIME, withInsights, (a, v) => a.getRecordingWithInsights(variable(v, "id"))),
  );

  server.registerResource(
    "insight-content",
    new ResourceTemplate(`${RESOURCE_BASE}/{id}/insights/{insightId}`, { list: undefined }),
    {
      title: "Insight content",
      description:
        "Content of one insight (GET /recordings/{id}/insights/{insightId}); insightId is " +
        "e.g. systemSummaries[].id.",
      mimeType: JSON_MIME,
    },
    read(JSON_MIME, insights, (a, v) =>
      a.getInsightContent(variable(v, "id"), variable(v, "insightId")),
    ),
  );

  server.registerResource(
    "template-content",
    new ResourceTemplate(`${RESOURCE_BASE}/{id}/templates/{templateId}`, { list: undefined }),
    {
      title: "Recap template content",
      description:
        "Content of one recap template (GET /recordings/{id}/templates/{templateId}); " +
        "templateId is systemTemplates[].id, not its templateId field.",
      mimeType: JSON_MIME,
    },
    read(JSON_MIME, insights, (a, v) =>
      a.getTemplateContent(variable(v, "id"), variable(v, "templateId")),
    ),
  );

  server.registerResource(
    "transcript",
    new ResourceTemplate(`${RESOURCE_BASE}/{id}/transcript`, { list: undefined }),
    {
      title: "Transcript (WebVTT)",
      description: "A recording's raw WebVTT transcript (GET /recordings/{id}/transcript).",
      mimeType: VTT_MIME,
    },
    read(VTT_MIME, vtt, (a, v) => a.getTranscript(variable(v, "id"))),
  );
}

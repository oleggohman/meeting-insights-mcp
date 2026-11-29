// check_connection: token status plus one cheap probe per API scope. Never returns the token
// value or meeting content (only statuses; the transcript body is cancelled unread).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MeetingInsightsError, toToolError } from "../api/errors.js";
import type { Recording } from "../api/types.js";
import type { ToolContext, ToolRunner } from "../server.js";
import { READ_ONLY_ANNOTATIONS, strictInput, toolResult } from "./result.js";

export const SCOPES = {
  metadata: "extapi/metadata/r",
  insights: "extapi/insights/r",
  monitor: "extapi/monitor/r",
  vtt: "extapi/vtt/r",
} as const;

/** How many recordings are scanned for one with a Ready transcript. */
const VTT_CANDIDATES = 10;
const HOUR_MS = 3_600_000;

export interface ScopeResult {
  /** `OK`, `FORBIDDEN` (HTTP 403), `ERROR <code>` or `UNTESTED`. */
  status: string;
  probe: string;
  httpStatus?: number;
  detail?: string;
}

export interface ConnectionReport {
  hosts: { api: string; iam: string };
  token: { status: "OK" | "ERROR"; error?: string } & Partial<{
    hasToken: boolean;
    expiresAt: string;
    expiresInSeconds: number;
  }>;
  scopes: Record<string, ScopeResult>;
}

const PROBES = {
  metadata: "GET /recordings?limit=1",
  insights: "GET /recordings/insights?limit=1",
  monitor: "GET /auditLogs?from=<now-1h>&pageSize=1",
  vtt: "GET /recordings/{id}/transcript (status only)",
} as const;

function failure(probe: string, error: unknown): ScopeResult {
  const detail = toToolError(error);
  if (!(error instanceof MeetingInsightsError)) return { status: "ERROR UNKNOWN", probe, detail };
  const httpStatus = error.status > 0 ? { httpStatus: error.status } : {};
  const status = error.status === 403 ? "FORBIDDEN" : `ERROR ${error.code}`;
  return { status, probe, ...httpStatus, detail };
}

async function probe(name: keyof typeof PROBES, call: () => Promise<unknown>) {
  try {
    await call();
    return { status: "OK", probe: PROBES[name] } satisfies ScopeResult;
  } catch (error) {
    return failure(PROBES[name], error);
  }
}

const untested = (name: keyof typeof PROBES, detail: string): ScopeResult => ({
  status: "UNTESTED",
  probe: PROBES[name],
  detail,
});

function hasReadyTranscript(recording: Recording): boolean {
  const content = recording.content as { transcriptionInfo?: unknown } | null | undefined;
  const info = content?.transcriptionInfo;
  return (
    Array.isArray(info) &&
    info.some(
      (entry: unknown) =>
        (entry as { vttFiles?: { status?: unknown } } | null)?.vttFiles?.status === "Ready",
    )
  );
}

async function probeVtt(ctx: ToolContext): Promise<ScopeResult> {
  let recordings: Recording[];
  try {
    const page = await ctx.api.listRecordings({ limit: VTT_CANDIDATES, withContent: true });
    recordings = page?.recordings ?? [];
  } catch (error) {
    return untested("vtt", `could not list recordings with content: ${toToolError(error)}`);
  }
  const candidate = recordings.find(
    (r) => typeof r.id === "string" && r.id && hasReadyTranscript(r),
  );
  if (!candidate) {
    return untested(
      "vtt",
      `no recording with a Ready transcript among the first ${VTT_CANDIDATES} listed`,
    );
  }
  const id = candidate.id as string;
  return probe("vtt", () => ctx.api.probeTranscript(id));
}

export async function checkConnection(ctx: ToolContext): Promise<ConnectionReport> {
  const hosts = { api: ctx.config.host, iam: ctx.config.iamHost };
  try {
    await ctx.tokens.getToken();
  } catch (error) {
    const reason = "no token: probe not run";
    return {
      hosts,
      token: { status: "ERROR", error: toToolError(error) },
      scopes: {
        [SCOPES.metadata]: untested("metadata", reason),
        [SCOPES.insights]: untested("insights", reason),
        [SCOPES.monitor]: untested("monitor", reason),
        [SCOPES.vtt]: untested("vtt", reason),
      },
    };
  }

  // Sequential on purpose: four light requests, kind to the rate limit.
  const metadata = await probe("metadata", () => ctx.api.listRecordings({ limit: 1 }));
  const insights = await probe("insights", () => ctx.api.listRecordingsWithInsights({ limit: 1 }));
  const from = new Date(ctx.now() - HOUR_MS).toISOString();
  const monitor = await probe("monitor", () => ctx.api.getAuditLogs({ from, pageSize: 1 }));
  const vtt =
    metadata.status === "OK"
      ? await probeVtt(ctx)
      : untested("vtt", "metadata probe failed, so no recording to test");

  return {
    hosts,
    token: { status: "OK", ...ctx.tokens.status() },
    scopes: {
      [SCOPES.metadata]: metadata,
      [SCOPES.insights]: insights,
      [SCOPES.monitor]: monitor,
      [SCOPES.vtt]: vtt,
    },
  };
}

export function registerConnectionTool(server: McpServer, run: ToolRunner): void {
  server.registerTool(
    "check_connection",
    {
      title: "Check Meeting Insights connection",
      description:
        "Checks the Meeting Insights API connection: configured hosts, bearer token expiry " +
        "(never the token itself) and one probe per scope, each reported as OK, FORBIDDEN " +
        "(HTTP 403), ERROR <code> or UNTESTED. Probes: extapi/metadata/r (GET /recordings), " +
        "extapi/insights/r (GET /recordings/insights, also needs metadata), extapi/monitor/r " +
        "(GET /auditLogs, last hour) and extapi/vtt/r (transcript status of the first recording " +
        "with a Ready transcript; untested if there is none). Returns no meeting content.",
      // No arguments, but still strict: an unknown one is a validation error like on every tool.
      inputSchema: strictInput({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () => run(async (ctx) => toolResult(await checkConnection(ctx))),
  );
}

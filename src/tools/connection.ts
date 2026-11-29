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
  /** Gateway mode only, before the hosts. */
  mode?: "gateway" | "gateway-admin";
  /** Gateway mode only: the caller email the server answers for. */
  caller?: string;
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

type ProbeName = keyof typeof PROBES;

/**
 * Gateway mode: the lists go to the caller's endpoints (the scoped API rewrites them) and no log
 * endpoint is called.
 */
const GATEWAY_PROBES: Record<ProbeName, string> = {
  ...PROBES,
  metadata: "GET /recordings/user/{caller}?limit=1",
  insights: "GET /recordings/insights/user/{caller}?limit=1",
  monitor: "none (the log endpoints are not called in gateway mode)",
};

const GATEWAY_MONITOR = "not available in gateway mode";

function failure(probe: string, error: unknown): ScopeResult {
  const detail = toToolError(error);
  if (!(error instanceof MeetingInsightsError)) return { status: "ERROR UNKNOWN", probe, detail };
  const httpStatus = error.status > 0 ? { httpStatus: error.status } : {};
  const status = error.status === 403 ? "FORBIDDEN" : `ERROR ${error.code}`;
  return { status, probe, ...httpStatus, detail };
}

const probesFor = (ctx: ToolContext) => (ctx.access.mode === "gateway" ? GATEWAY_PROBES : PROBES);

async function probe(label: string, call: () => Promise<unknown>) {
  try {
    await call();
    return { status: "OK", probe: label } satisfies ScopeResult;
  } catch (error) {
    return failure(label, error);
  }
}

const untested = (label: string, detail: string): ScopeResult => ({
  status: "UNTESTED",
  probe: label,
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
  const label = probesFor(ctx).vtt;
  let recordings: Recording[];
  try {
    const page = await ctx.api.listRecordings({ limit: VTT_CANDIDATES, withContent: true });
    recordings = page?.recordings ?? [];
  } catch (error) {
    return untested(label, `could not list recordings with content: ${toToolError(error)}`);
  }
  const candidate = recordings.find(
    (r) => typeof r.id === "string" && r.id && hasReadyTranscript(r),
  );
  if (!candidate) {
    return untested(
      label,
      `no recording with a Ready transcript among the first ${VTT_CANDIDATES} listed`,
    );
  }
  const id = candidate.id as string;
  return probe(label, () => ctx.api.probeTranscript(id));
}

export async function checkConnection(ctx: ToolContext): Promise<ConnectionReport> {
  const gateway = ctx.access.mode === "gateway";
  // Local mode keeps its exact report shape; gateway mode leads with the mode and the caller.
  // An admin caller gets the local probes (org-wide lists and the audit log).
  const identity: Pick<ConnectionReport, "mode" | "caller"> =
    ctx.access.mode === "local" ? {} : { mode: ctx.access.mode, caller: ctx.access.caller };
  const labels = probesFor(ctx);
  const hosts = { api: ctx.config.host, iam: ctx.config.iamHost };
  try {
    await ctx.tokens.getToken();
  } catch (error) {
    const reason = "no token: probe not run";
    return {
      ...identity,
      hosts,
      token: { status: "ERROR", error: toToolError(error) },
      scopes: {
        [SCOPES.metadata]: untested(labels.metadata, reason),
        [SCOPES.insights]: untested(labels.insights, reason),
        [SCOPES.monitor]: untested(labels.monitor, gateway ? GATEWAY_MONITOR : reason),
        [SCOPES.vtt]: untested(labels.vtt, reason),
      },
    };
  }

  // Sequential on purpose: four light requests, kind to the rate limit.
  const metadata = await probe(labels.metadata, () => ctx.api.listRecordings({ limit: 1 }));
  const insights = await probe(labels.insights, () =>
    ctx.api.listRecordingsWithInsights({ limit: 1 }),
  );
  const from = new Date(ctx.now() - HOUR_MS).toISOString();
  // The scoped API refuses the log methods, so gateway mode does not even try.
  const monitor = gateway
    ? untested(labels.monitor, GATEWAY_MONITOR)
    : await probe(labels.monitor, () => ctx.api.getAuditLogs({ from, pageSize: 1 }));
  const vtt =
    metadata.status === "OK"
      ? await probeVtt(ctx)
      : untested(labels.vtt, "metadata probe failed, so no recording to test");

  return {
    ...identity,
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

const LOCAL_DESCRIPTION =
  "Checks the Meeting Insights API connection: configured hosts, bearer token expiry " +
  "(never the token itself) and one probe per scope, each reported as OK, FORBIDDEN " +
  "(HTTP 403), ERROR <code> or UNTESTED. Probes: extapi/metadata/r (GET /recordings), " +
  "extapi/insights/r (GET /recordings/insights, also needs metadata), extapi/monitor/r " +
  "(GET /auditLogs, last hour) and extapi/vtt/r (transcript status of the first recording " +
  "with a Ready transcript; untested if there is none). Returns no meeting content.";

// Gateway mode never calls the log endpoints, so the monitor scope is always UNTESTED there.
const GATEWAY_DESCRIPTION =
  "Checks the Meeting Insights API connection in gateway mode: the mode, the caller email " +
  "the server answers for, configured hosts, bearer token expiry (never the token itself) " +
  "and one probe per scope, each reported as OK, FORBIDDEN (HTTP 403), ERROR <code> or " +
  "UNTESTED. Probes: extapi/metadata/r (GET /recordings/user/{caller}), extapi/insights/r " +
  "(GET /recordings/insights/user/{caller}, also needs metadata) and extapi/vtt/r " +
  "(transcript status of the caller's first recording with a Ready transcript; untested if " +
  "there is none); extapi/monitor/r is always UNTESTED, the log tools are not available in " +
  "gateway mode. Returns no meeting content.";

// A gateway admin caller sees everything, so the probes are the local ones.
const ADMIN_DESCRIPTION =
  "Checks the Meeting Insights API connection in gateway mode for an admin caller: the mode " +
  "(gateway-admin, all data, like local mode), the caller email, configured hosts, bearer " +
  "token expiry (never the token itself) and one probe per scope, each reported as OK, " +
  "FORBIDDEN (HTTP 403), ERROR <code> or UNTESTED. Probes: extapi/metadata/r (GET /recordings), " +
  "extapi/insights/r (GET /recordings/insights, also needs metadata), extapi/monitor/r " +
  "(GET /auditLogs, last hour) and extapi/vtt/r (transcript status of the first recording " +
  "with a Ready transcript; untested if there is none). Returns no meeting content.";

export function registerConnectionTool(
  server: McpServer,
  run: ToolRunner,
  options: { gateway?: boolean; admin?: boolean } = {},
): void {
  const description = options.gateway
    ? GATEWAY_DESCRIPTION
    : options.admin
      ? ADMIN_DESCRIPTION
      : LOCAL_DESCRIPTION;
  server.registerTool(
    "check_connection",
    {
      title: "Check Meeting Insights connection",
      description,
      // No arguments, but still strict: an unknown one is a validation error like on every tool.
      inputSchema: strictInput({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () => run(async (ctx) => toolResult(await checkConnection(ctx))),
  );
}

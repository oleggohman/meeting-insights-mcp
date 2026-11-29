// Recording list tools: one tool per list operation over a shared filter schema, with optional
// auto-pagination (allPages) that walks page numbers itself.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { collectPages, extractRecordings } from "../api/paginate.js";
import type { RecordingFilters } from "../api/recordings.js";
import type { RecordingsPage } from "../api/types.js";
import type { ToolContext, ToolRunner } from "../server.js";
import { SCOPES } from "./connection.js";
import { READ_ONLY_ANNOTATIONS, strictInput, toolResult } from "./result.js";

/** Largest `limit` the live API accepts (51+ is a 400 INVALID_REQUEST; the spec sets no maximum). */
export const MAX_LIMIT = 50;
/** Page size used on every request of an allPages walk. */
export const ALL_PAGES_PAGE_SIZE = MAX_LIMIT;
export const DEFAULT_MAX_ITEMS = 100;
export const MAX_MAX_ITEMS = 1000;

const isoDate = (what: string) =>
  z.iso
    .datetime({ offset: true })
    .optional()
    .describe(`${what} (ISO 8601 date-time with Z or an offset, e.g. 2026-06-01T00:00:00Z)`);

const upnList = (what: string) =>
  z.array(z.string().min(1)).optional().describe(`${what} (UPNs, repeated query parameter)`);

/** Filters and paging shared by the four recordings list tools (spec parameter names). */
const FILTER_SHAPE = {
  from: isoDate("Start of the time window (API default: 7 days before `to`)"),
  to: isoDate("End of the time window (API default: now)"),
  ownersUpns: upnList("Only recordings owned by these users"),
  participants: upnList("Only recordings with these participants"),
  sharedExternalOnly: z.boolean().optional().describe("Only recordings shared externally"),
  sharedWithOrgOnly: z.boolean().optional().describe("Only recordings shared with the org"),
  includeFailed: z.boolean().optional().describe("Include failed recordings"),
  meetingStatus: z.enum(["ready", "edit"]).optional().describe("Meeting status: ready or edit"),
  systemMeetingId: z.string().min(1).optional().describe("System meeting id"),
  withContent: z
    .boolean()
    .optional()
    .describe("Include `content` (audio/video/transcription info, e.g. vttFiles.status)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(
      `Page size (1 to ${MAX_LIMIT}, API default 10; max ${MAX_LIMIT} is the live API limit, ` +
        `the published spec states none); ignored with allPages (${ALL_PAGES_PAGE_SIZE} per page)`,
    ),
  page: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Page number, 0-based; with allPages it is the start page"),
  sortBy: z.enum(["startTime", "creatorName", "subject"]).optional().describe("Sort field"),
  sortDirection: z
    .union([z.literal(1), z.literal(-1)])
    .optional()
    .describe("1 = ascending, -1 = descending"),
  allPages: z
    .boolean()
    .optional()
    .describe(
      `Fetch consecutive pages (${ALL_PAGES_PAGE_SIZE} per page) until the last page or maxItems`,
    ),
  maxItems: z
    .number()
    .int()
    .min(1)
    .max(MAX_MAX_ITEMS)
    .optional()
    .describe(
      `With allPages: most recordings returned (default ${DEFAULT_MAX_ITEMS}, max ${MAX_MAX_ITEMS})`,
    ),
};

const upnShape = (what: string) => ({ upn: z.string().trim().min(1).describe(what) });
const UPN_SHAPE = upnShape("User principal name (e.g. user@example.com)");
/** Gateway mode: the scoped API refuses any `upn` other than the caller. */
const GATEWAY_UPN_SHAPE = upnShape(
  "Your own email (the caller); other users are refused in gateway mode",
);

type ListArgs = RecordingFilters & { allPages?: boolean; maxItems?: number };

/** Fetches one page with the given filters. */
type ListCall = (ctx: ToolContext, filters: RecordingFilters) => Promise<RecordingsPage>;

/** Drops undefined values so the client only sees filters the caller gave. */
export function definedOnly<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

async function listRecordings(ctx: ToolContext, call: ListCall, args: ListArgs) {
  const { allPages, maxItems, ...rest } = args;
  const filters = definedOnly(rest);
  if (!allPages) return toolResult(await call(ctx, filters));

  // allPages fixes the page size; any caller `limit` is replaced below.
  const { page: startPage = 0, ...base } = filters;
  const collected = await collectPages({
    fetchPage: (page) => call(ctx, { ...base, limit: ALL_PAGES_PAGE_SIZE, page }),
    startPage,
    firstPage: 0,
    maxItems: maxItems ?? DEFAULT_MAX_ITEMS,
    extract: extractRecordings,
  });
  return toolResult({
    recordings: collected.items,
    count: collected.items.length,
    startPage,
    pagesFetched: collected.pagesFetched,
    truncated: collected.truncated,
  });
}

const COMMON_RULES =
  `Recordings pages are 0-based (\`page\`, \`limit\` 1 to ${MAX_LIMIT}, API default 10; ` +
  `the API rejects a larger limit). ` +
  "Dates are ISO 8601 with Z or an offset. " +
  "Without `from`/`to` the API returns the last 7 days (`from` defaults to 7 days before `to`, " +
  "`to` to now): pass `from` for anything older. " +
  `With allPages: true the tool walks pages of ${ALL_PAGES_PAGE_SIZE} from \`page\` (default 0) and returns ` +
  `{recordings, count, startPage, pagesFetched, truncated}, stopping at maxItems ` +
  `(default ${DEFAULT_MAX_ITEMS}, max ${MAX_MAX_ITEMS}); truncated: true means more may exist. ` +
  "Without allPages it returns the API page as-is ({pageRecord, recordings}). " +
  "Use withContent: true to see content.transcriptionInfo[].vttFiles.status " +
  '(a transcript is available when it is "Ready").';

const INSIGHTS_RULE =
  "On this list, from/to filter on transcript/insight creation time, not meeting start. ";

interface ListToolSpec {
  name: string;
  title: string;
  summary: string;
  scopes: readonly string[];
}

function description(spec: ListToolSpec): string {
  const insights = spec.scopes.includes(SCOPES.insights) ? INSIGHTS_RULE : "";
  return `${spec.summary} Requires scopes: ${spec.scopes.join(" + ")}. ${insights}${COMMON_RULES}`;
}

const GATEWAY_UPN_RULE =
  "In gateway mode `upn` must be your own email (the `caller` shown by check_connection); " +
  "any other value is refused with NOT_PERMITTED.";

/**
 * Summaries per mode. The gateway texts describe what the scoped API serves (the caller's own
 * recordings) and never name the caller: the tool list is the same for every gateway caller.
 */
const SUMMARIES = {
  local: {
    list_recordings: "Lists meeting recordings of the tenant (GET /recordings).",
    list_user_recordings: "Lists the meeting recordings of one user (GET /recordings/user/{upn}).",
    list_recordings_with_insights:
      "Lists meeting recordings of the tenant together with their insights " +
      "(GET /recordings/insights).",
    list_user_recordings_with_insights:
      "Lists the meeting recordings of one user together with their insights " +
      "(GET /recordings/insights/user/{upn}).",
  },
  gateway: {
    list_recordings:
      "Lists your meeting recordings: the ones you own or attended (gateway mode: served from " +
      "GET /recordings/user/{caller}, never the whole tenant).",
    list_user_recordings:
      "Lists your own meeting recordings (GET /recordings/user/{upn}). " +
      `${GATEWAY_UPN_RULE} Same result as list_recordings.`,
    list_recordings_with_insights:
      "Lists your meeting recordings (owned or attended) together with their insights " +
      "(gateway mode: served from GET /recordings/insights/user/{caller}).",
    list_user_recordings_with_insights:
      "Lists your own meeting recordings with their insights " +
      `(GET /recordings/insights/user/{upn}). ${GATEWAY_UPN_RULE} ` +
      "Same result as list_recordings_with_insights.",
  },
} as const;

export interface RecordingListToolOptions {
  /** Gateway mode (a scoped caller, not an admin): describe the caller's own recordings. */
  readonly gateway?: boolean;
}

export function registerRecordingListTools(
  server: McpServer,
  run: ToolRunner,
  options: RecordingListToolOptions = {},
): void {
  const summaries = options.gateway ? SUMMARIES.gateway : SUMMARIES.local;
  const upnShape = options.gateway ? GATEWAY_UPN_SHAPE : UPN_SHAPE;
  const metadata = [SCOPES.metadata] as const;
  const withInsights = [SCOPES.metadata, SCOPES.insights] as const;

  const global = (spec: ListToolSpec, call: ListCall) =>
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: description(spec),
        inputSchema: strictInput(FILTER_SHAPE),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) => run((ctx) => listRecordings(ctx, call, args), spec.scopes),
    );

  const perUser = (
    spec: ListToolSpec,
    call: (ctx: ToolContext, upn: string, filters: RecordingFilters) => Promise<RecordingsPage>,
  ) =>
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: description(spec),
        inputSchema: strictInput({ ...upnShape, ...FILTER_SHAPE }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      ({ upn, ...args }) =>
        run((ctx) => listRecordings(ctx, (c, f) => call(c, upn, f), args), spec.scopes),
    );

  global(
    {
      name: "list_recordings",
      title: "List recordings",
      summary: summaries.list_recordings,
      scopes: metadata,
    },
    (ctx, filters) => ctx.api.listRecordings(filters),
  );
  perUser(
    {
      name: "list_user_recordings",
      title: "List a user's recordings",
      summary: summaries.list_user_recordings,
      scopes: metadata,
    },
    (ctx, upn, filters) => ctx.api.listUserRecordings(upn, filters),
  );
  global(
    {
      name: "list_recordings_with_insights",
      title: "List recordings with insights",
      summary: summaries.list_recordings_with_insights,
      scopes: withInsights,
    },
    (ctx, filters) => ctx.api.listRecordingsWithInsights(filters),
  );
  perUser(
    {
      name: "list_user_recordings_with_insights",
      title: "List a user's recordings with insights",
      summary: summaries.list_user_recordings_with_insights,
      scopes: withInsights,
    },
    (ctx, upn, filters) => ctx.api.listUserRecordingsWithInsights(upn, filters),
  );
}

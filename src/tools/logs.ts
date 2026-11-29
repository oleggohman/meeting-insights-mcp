// Monitoring log tools: audit, system activity and API activity logs, with optional
// auto-pagination (allPages). All three are 1-based with `pageSize` (audit logs deviate from the spec).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type {
  ApiActivityLogFilters,
  AuditLogFilters,
  SystemActivityLogFilters,
} from "../api/logs.js";
import {
  collectPages,
  extractActivityLogs,
  extractAuditLogs,
  type ExtractedPage,
} from "../api/paginate.js";
import type { ToolContext, ToolRunner } from "../server.js";
import { SCOPES } from "./connection.js";
import { DEFAULT_MAX_ITEMS, MAX_MAX_ITEMS, definedOnly } from "./recordings.js";
import { READ_ONLY_ANNOTATIONS, strictInput, toolResult } from "./result.js";

/** Default window of get_api_activity_logs when `from` is omitted. */
export const API_LOGS_DEFAULT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Page size of an allPages walk over the log endpoints (their pageSize maximum). */
const LOGS_ALL_PAGES_PAGE_SIZE = 100;

const LOG_TYPES = [
  "Info",
  "Alarm",
  "AlarmClear",
  "Warning",
  "WarningClear",
  "Error",
  "ErrorClear",
] as const;
const SYSTEM_ACTIVITY_TYPES = [
  "License",
  "Storage",
  "Configuration",
  "AI",
  "AadConnection",
  "Meetings",
  "AadSync",
  "Script",
  "Users",
  "Tenant",
  "InstantMessages",
  "SmartSearchIndex",
] as const;
/** Lowercase values of the `action` query parameter (not the HttpAction response schema). */
const HTTP_ACTIONS = [
  "get",
  "post",
  "put",
  "delete",
  "patch",
  "head",
  "options",
  "connect",
  "trace",
] as const;

/** Known AuditItem values (spec), documented only: the parameter is a free string. */
const AUDIT_ITEMS =
  "DefaultAdmin, RecordingProfile, DeviceRecordingProfile, AnalyticsProfile, ClassificationProfile, " +
  "AccessProfile, Group, User, Device, Call, Tag, Note, Tenant, LegalHold, AutoSyncWithAad, QuickStart, " +
  "AuditTrail, Interactions, UserCallStatus, ConnectToM365, SystemActivityLog, Tools, Branding, Licenses, " +
  "Storage, HelpCenter, MyActiveCalls, Logo, AiCustomTemplate, UserLanguage, TeamsApp, Transcript, " +
  "AiInsights, InstantMessages, AiPreBuildTemplate, LicensingProfile, ApiConfiguration, ApiActivityLogs, " +
  "AiTemplate, Integration, Meeting, Snippet, System, UserProfile, AdminProfile, Global, ManualSync, " +
  "ListView, Settings, RecordingNotification, MobileApp, ExternalBot, Organizational";

/** Known AuditActivity values (spec), documented only: the parameter is a free string. */
const AUDIT_ACTIVITIES =
  "Login, Logout, Add, Modify, View, Delete, Export, Play, SendMail, Disabled, Access, Upload, " +
  "Download, Publish, Suspend, UnSuspend, Get, Searched, Anonymized, AnonymizeStarted, " +
  "AnonymizeCompleted, AnonymizeFailed, Paused, Resumed, Copied, Executed, Reset";

const DATE_HINT = "ISO 8601 date-time with Z or an offset, e.g. 2026-06-01T00:00:00Z";
const date = (what: string) => z.iso.datetime({ offset: true }).describe(`${what} (${DATE_HINT})`);

const ALL_PAGES_SHAPE = {
  allPages: z
    .boolean()
    .optional()
    .describe("Fetch consecutive pages (100 per page) until the last page or maxItems"),
  maxItems: z
    .number()
    .int()
    .min(1)
    .max(MAX_MAX_ITEMS)
    .optional()
    .describe(
      `With allPages: most entries returned (default ${DEFAULT_MAX_ITEMS}, max ${MAX_MAX_ITEMS})`,
    ),
};

/** Paging shared by all three log tools (1-based, pageSize 1..100). */
const LOG_PAGING_SHAPE = {
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Page number, 1-based; with allPages it is the start page"),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Page size (1..100, API default 10); ignored with allPages (100 per page)"),
};

const AUDIT_SHAPE = {
  from: date("Start of the time window (required)"),
  to: date("End of the time window (API default: now)").optional(),
  userUpns: z
    .array(z.string().min(1))
    .optional()
    .describe("Only logs of these users (UPNs, repeated query parameter)"),
  item: z.string().optional().describe("Item the activity was performed on (see the description)"),
  activity: z.string().optional().describe("Audit action, e.g. login (see the description)"),
  description: z.string().optional().describe("Text contained in the log description"),
  ...LOG_PAGING_SHAPE,
  sortDirection: z
    .union([z.literal(1), z.literal(-1)])
    .optional()
    .describe("1 = ascending, -1 = descending (API default -1)"),
  sort: z.string().optional().describe("Sort key: timeStamp, name, item or action"),
  ...ALL_PAGES_SHAPE,
};

const SYSTEM_SHAPE = {
  from: date("Start of the time window (required)"),
  to: date("End of the time window (API default: now)").optional(),
  logType: z.enum(LOG_TYPES).optional().describe("Severity / category of the log"),
  activityType: z.enum(SYSTEM_ACTIVITY_TYPES).optional().describe("Subsystem that raised the log"),
  ...LOG_PAGING_SHAPE,
  sort: z
    .string()
    .optional()
    .describe("activityDateTime, logType or systemActivityType, optionally followed by ' desc'"),
  ...ALL_PAGES_SHAPE,
};

const API_SHAPE = {
  from: date(
    `Start of the time window (default: \`to\`, or now, minus ${API_LOGS_DEFAULT_DAYS} days)`,
  ).optional(),
  to: date("End of the time window (API default: now)").optional(),
  action: z.enum(HTTP_ACTIONS).optional().describe("HTTP method, lowercase"),
  ...LOG_PAGING_SHAPE,
  sort: z
    .string()
    .optional()
    .describe("requestDateTime, responseTime or action, optionally followed by ' desc'"),
  ...ALL_PAGES_SHAPE,
};

interface WalkOptions<F, P, T> {
  filters: F & { allPages?: boolean; maxItems?: number };
  fetch: (filters: F) => Promise<P>;
  firstPage: 0 | 1;
  /** Array key of the response, reused in the allPages result. */
  itemsKey: string;
  extract: (body: P) => ExtractedPage<T>;
}

/** One page as-is, or with allPages a walk of 100-item pages from `page` (default firstPage). */
async function listLogs<F extends { page?: number }, P, T>(options: WalkOptions<F, P, T>) {
  const { allPages, maxItems, ...rest } = options.filters;
  const filters = definedOnly(rest) as unknown as F;
  if (!allPages) return toolResult(await options.fetch(filters));

  const { page: startPage = options.firstPage, ...base } = filters;
  const collected = await collectPages({
    fetchPage: (page) =>
      options.fetch({ ...base, pageSize: LOGS_ALL_PAGES_PAGE_SIZE, page } as unknown as F),
    startPage,
    firstPage: options.firstPage,
    maxItems: maxItems ?? DEFAULT_MAX_ITEMS,
    extract: options.extract,
  });
  return toolResult({
    [options.itemsKey]: collected.items,
    count: collected.items.length,
    startPage,
    pagesFetched: collected.pagesFetched,
    truncated: collected.truncated,
  });
}

const allPagesRule = (itemsKey: string, start: number) =>
  `With allPages: true the tool walks pages of 100 from \`page\` (default ${start}) and returns ` +
  `{${itemsKey}, count, startPage, pagesFetched, truncated}, stopping at maxItems ` +
  `(default ${DEFAULT_MAX_ITEMS}, max ${MAX_MAX_ITEMS}); truncated: true means more may exist. ` +
  "Without allPages it returns the API page as-is.";

const DATES_RULE = "Dates are ISO 8601 with Z or an offset.";

function config<Shape extends z.ZodRawShape>(
  title: string,
  description: string,
  inputSchema: Shape,
) {
  return {
    title,
    description: `${description} Requires scopes: ${SCOPES.monitor}.`,
    inputSchema: strictInput(inputSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  };
}

export function registerLogTools(server: McpServer, run: ToolRunner): void {
  const scopes = [SCOPES.monitor] as const;

  server.registerTool(
    "get_audit_logs",
    config(
      "Get audit logs",
      "Gets the user audit trail (GET /auditLogs): who did what, on which item. " +
        "`from` is required. Pages are 1-based (`page` >= 1, `pageSize` 1..100, API default 10); " +
        "this differs from the published spec (0-based `page`, `limit`), which the live API does " +
        "not follow. " +
        `${DATES_RULE} item and activity are free strings (case as the API accepts them, e.g. ` +
        `activity=login). Known item values: ${AUDIT_ITEMS}. ` +
        `Known activity values: ${AUDIT_ACTIVITIES}. ${allPagesRule("data", 1)}`,
      AUDIT_SHAPE,
    ),
    (args) =>
      run(
        (ctx: ToolContext) =>
          listLogs({
            filters: args as AuditLogFilters & typeof args,
            fetch: (f: AuditLogFilters) => ctx.api.getAuditLogs(f),
            firstPage: 1,
            itemsKey: "data",
            extract: extractAuditLogs,
          }),
        scopes,
      ),
  );

  server.registerTool(
    "get_system_activity_logs",
    config(
      "Get system activity logs",
      "Gets system activity logs (GET /systemActivityLogs): licence, storage, AI, sync and other " +
        "subsystem events. `from` is required. Pages are 1-based (`page` >= 1, `pageSize` 1..100, " +
        `API default 10). ${DATES_RULE} ${allPagesRule("data", 1)}`,
      SYSTEM_SHAPE,
    ),
    (args) =>
      run(
        (ctx: ToolContext) =>
          listLogs({
            filters: args as SystemActivityLogFilters & typeof args,
            fetch: (f: SystemActivityLogFilters) => ctx.api.getSystemActivityLogs(f),
            firstPage: 1,
            itemsKey: "data",
            extract: extractActivityLogs,
          }),
        scopes,
      ),
  );

  server.registerTool(
    "get_api_activity_logs",
    config(
      "Get API activity logs",
      "Gets the log of calls made to the integration API (GET /apiActivityLogs). " +
        `When \`from\` is omitted it defaults to \`to\` (or now) minus ${API_LOGS_DEFAULT_DAYS} days ` +
        "(the API rejects requests without it). action is a lowercase HTTP method. " +
        "Pages are 1-based (`page` >= 1, `pageSize` 1..100, API default 10). " +
        `${DATES_RULE} ${allPagesRule("data", 1)}`,
      API_SHAPE,
    ),
    (args) =>
      run((ctx: ToolContext) => {
        // Relative to `to` when it is given, so the default window never starts after its end.
        const end = args.to === undefined ? ctx.now() : Date.parse(args.to);
        const from = args.from ?? new Date(end - API_LOGS_DEFAULT_DAYS * DAY_MS).toISOString();
        return listLogs({
          filters: { ...args, from } as ApiActivityLogFilters & typeof args,
          fetch: (f: ApiActivityLogFilters) => ctx.api.getApiActivityLogs(f),
          firstPage: 1,
          itemsKey: "data",
          extract: extractActivityLogs,
        });
      }, scopes),
  );
}

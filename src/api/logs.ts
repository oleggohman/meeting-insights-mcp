// Log operations: audit, system activity and API activity logs over the HTTP core.
import type { Http } from "./http.js";
import type { ActivityLogsPage, AuditLogsPage } from "./types.js";

/**
 * `getAuditLogs` query. The live API deviates from the spec: `page` is 1-based (0 is rejected)
 * and the page size is `pageSize` (the spec's `limit` is ignored).
 */
export interface AuditLogFilters {
  from: string;
  to?: string;
  userUpns?: readonly string[];
  item?: string;
  activity?: string;
  description?: string;
  pageSize?: number;
  page?: number;
  sortDirection?: 1 | -1;
  sort?: string;
}

export type LogType =
  "Info" | "Alarm" | "AlarmClear" | "Warning" | "WarningClear" | "Error" | "ErrorClear";

export type SystemActivityType =
  | "License"
  | "Storage"
  | "Configuration"
  | "AI"
  | "AadConnection"
  | "Meetings"
  | "AadSync"
  | "Script"
  | "Users"
  | "Tenant"
  | "InstantMessages"
  | "SmartSearchIndex";

/** `getSystemActivityLogs` query (spec parameter names; `page` is 1-based). */
export interface SystemActivityLogFilters {
  from: string;
  to?: string;
  logType?: LogType;
  activityType?: SystemActivityType;
  page?: number;
  pageSize?: number;
  sort?: string;
}

export type HttpAction =
  "get" | "post" | "put" | "delete" | "patch" | "head" | "options" | "connect" | "trace";

/** `getApiActivityLogs` query (spec parameter names; `page` is 1-based; `from` optional). */
export interface ApiActivityLogFilters {
  from?: string;
  to?: string;
  action?: HttpAction;
  page?: number;
  pageSize?: number;
  sort?: string;
}

export interface LogsApi {
  getAuditLogs(filters: AuditLogFilters): Promise<AuditLogsPage>;
  getSystemActivityLogs(filters: SystemActivityLogFilters): Promise<ActivityLogsPage>;
  /** `from` is sent only when given; any default window belongs to the caller. */
  getApiActivityLogs(filters?: ApiActivityLogFilters): Promise<ActivityLogsPage>;
}

/** Builds the log methods over one shared `Http`; spreads next to `createRecordingsApi`. */
export function createLogsApi(http: Pick<Http, "request">): LogsApi {
  return {
    getAuditLogs: async (filters) => http.request<AuditLogsPage>("/auditLogs", { ...filters }),
    getSystemActivityLogs: async (filters) =>
      http.request<ActivityLogsPage>("/systemActivityLogs", { ...filters }),
    getApiActivityLogs: async (filters = {}) =>
      http.request<ActivityLogsPage>("/apiActivityLogs", { ...filters }),
  };
}

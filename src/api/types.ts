// Minimal response types: only the fields the code reads are typed; everything else passes through.

/** Page metadata of the recordings lists (0-based `page`); also the spec's audit-log shape. */
export interface PageRecord {
  page: number;
  pageSize: number;
  /** Absolute URL of the next page; read only as a stop signal, never fetched. */
  nextPage?: string | null;
  previousPage?: string | null;
  pagesCount: number;
  totalCount: number;
}

/** One recording; untyped fields (owner, insights, content, ...) pass through as `unknown`. */
export interface Recording {
  id?: string | null;
  subject?: string | null;
  startTime?: string | null;
  [key: string]: unknown;
}

/** Response of the four recordings list operations. */
export interface RecordingsPage {
  pageRecord?: PageRecord;
  recordings?: Recording[];
  [key: string]: unknown;
}

/** One log entry (audit, system or API activity); all fields pass through. */
export interface LogEntry {
  [key: string]: unknown;
}

/** Response of the system and API activity logs operations (1-based top-level `page`). */
export interface ActivityLogsPage {
  data?: LogEntry[];
  page?: number;
  pageSize?: number;
  /** Absolute URL of the next page; read only as a stop signal, never fetched. */
  nextPage?: string | null;
  pagesCount?: number;
  totalCount?: number;
  [key: string]: unknown;
}

/**
 * Response of the audit logs operation. The live API returns the activity-log shape (top-level
 * `data`, 1-based `page`), not the spec's `pageRecord` + `userActivityLogs`; both are typed so
 * the extractor can still read the spec shape should the server ever return it.
 */
export interface AuditLogsPage extends ActivityLogsPage {
  pageRecord?: PageRecord;
  userActivityLogs?: LogEntry[];
}

/** Raw content of one insight or template item. */
export interface InsightContent {
  content?: string | null;
  contentType?: "text/html" | "text/plain" | "application/json";
  [key: string]: unknown;
}

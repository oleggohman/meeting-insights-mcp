// Page walker for list endpoints: walks page numbers itself and reads nextPage/pagesCount only as stop signals.
import type {
  ActivityLogsPage,
  AuditLogsPage,
  LogEntry,
  Recording,
  RecordingsPage,
} from "./types.js";

/** Hard cap on pages fetched in one walk, so a misbehaving server cannot loop forever. */
export const MAX_PAGES = 100;

/** What the walker needs from one response. */
export interface ExtractedPage<T> {
  items: readonly T[];
  /** Page number reported by the server (same numbering as the request). */
  page: number | undefined;
  pagesCount: number | undefined;
  /** Stop signal only (null/empty/missing => last page); the URL is never fetched. */
  nextPage: string | null | undefined;
  /** True when rows were removed from the page after the server sent it (see markRowsFiltered). */
  rowsFiltered?: boolean;
}

export interface CollectPagesOptions<P, T> {
  /** Fetches one page by number on the configured host (the caller builds the request). */
  fetchPage: (page: number) => Promise<P>;
  startPage: number;
  /** Number of the endpoint's first page: 0 for recordings, 1 for audit and activity logs. */
  firstPage: 0 | 1;
  maxItems: number;
  /** Override for the page cap (default MAX_PAGES). */
  maxPages?: number;
  extract: (body: P) => ExtractedPage<T>;
}

export interface CollectedPages<T> {
  items: T[];
  pagesFetched: number;
  /** True when more items may exist beyond what was returned (maxItems or page cap hit). */
  truncated: boolean;
}

function asArray<T>(value: unknown): readonly T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** A 2xx with an empty or `null` body reaches the extractors as undefined/null: an empty page. */
type Body<P> = P | null | undefined;

const ROWS_FILTERED = Symbol("meeting-insights.rowsFiltered");

/**
 * Marks a page whose rows were partly or fully removed after the server sent it (the gateway
 * access filter), so the walker does not take an emptied page for the last one. The mark is a
 * non-enumerable symbol: it is not serialized and a spread copy loses it.
 */
export function markRowsFiltered<P extends object>(page: P): P {
  Object.defineProperty(page, ROWS_FILTERED, { value: true, enumerable: false });
  return page;
}

export function extractRecordings(body: Body<RecordingsPage>): ExtractedPage<Recording> {
  const rowsFiltered = Object.getOwnPropertyDescriptor(body ?? {}, ROWS_FILTERED)?.value === true;
  return {
    ...(rowsFiltered ? { rowsFiltered } : {}),
    items: asArray<Recording>(body?.recordings),
    page: body?.pageRecord?.page,
    pagesCount: body?.pageRecord?.pagesCount,
    nextPage: body?.pageRecord?.nextPage,
  };
}

/** Live shape (top-level `data`) first; falls back to the spec's pageRecord + userActivityLogs. */
export function extractAuditLogs(body: Body<AuditLogsPage>): ExtractedPage<LogEntry> {
  if (!body || Array.isArray(body.data) || !Array.isArray(body.userActivityLogs)) {
    return extractActivityLogs(body);
  }
  return {
    items: asArray<LogEntry>(body.userActivityLogs),
    page: body.pageRecord?.page,
    pagesCount: body.pageRecord?.pagesCount,
    nextPage: body.pageRecord?.nextPage,
  };
}

export function extractActivityLogs(body: Body<ActivityLogsPage>): ExtractedPage<LogEntry> {
  return {
    items: asArray<LogEntry>(body?.data),
    page: body?.page,
    pagesCount: body?.pagesCount,
    nextPage: body?.nextPage,
  };
}

export async function collectPages<P, T>(
  options: CollectPagesOptions<P, T>,
): Promise<CollectedPages<T>> {
  const { fetchPage, startPage, firstPage, maxItems, extract } = options;
  const maxPages = options.maxPages ?? MAX_PAGES;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new RangeError("maxItems must be an integer >= 1");
  }
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new RangeError("maxPages must be an integer >= 1");
  }
  if (!Number.isInteger(startPage) || startPage < firstPage) {
    throw new RangeError(`startPage must be an integer >= ${firstPage}`);
  }

  const items: T[] = [];
  let page = startPage;
  let pagesFetched = 0;
  for (;;) {
    const extracted = extract(await fetchPage(page));
    pagesFetched += 1;
    const room = maxItems - items.length;
    items.push(...extracted.items.slice(0, room));

    // The requested counter always advances, so a server stuck on one page number still terminates.
    const reported = Number.isInteger(extracted.page) ? (extracted.page as number) : page;
    const current = Math.max(page, reported);
    const { pagesCount } = extracted;
    // An empty page ends the walk only when the server sent it empty.
    const isLast =
      (extracted.items.length === 0 && !extracted.rowsFiltered) ||
      !extracted.nextPage ||
      (typeof pagesCount === "number" && current - firstPage + 1 >= pagesCount);
    if (isLast) return { items, pagesFetched, truncated: extracted.items.length > room };
    if (items.length >= maxItems || pagesFetched >= maxPages) {
      return { items, pagesFetched, truncated: true };
    }
    page += 1;
  }
}

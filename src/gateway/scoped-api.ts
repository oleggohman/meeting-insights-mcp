// Gateway-mode access policy: a MeetingInsightsApi decorator that only lets one caller see the
// recordings they own or attended. Every per-user rule lives here; see the "Scoped API policy"
// section of docs/plans/20261129-gateway-per-user.md.
import { MeetingInsightsError } from "../api/errors.js";
import { markRowsFiltered } from "../api/paginate.js";
import { canonicalEmail } from "../config.js";
import type { RecordingFilters } from "../api/recordings.js";
import type { Recording, RecordingsPage } from "../api/types.js";
import type { Logger } from "../logger.js";
import type { MeetingInsightsApi } from "../server.js";
import type { AccessCache, AccessEntry } from "./access-cache.js";

/**
 * The one error for every denial and every 404: no request id or timestamp, so "exists but not
 * yours" and "does not exist" render identically in tools and resources.
 */
export const NOT_FOUND: MeetingInsightsError = Object.freeze(
  new MeetingInsightsError({ code: "RESOURCE_NOT_FOUND", status: 404, description: "not found" }),
);

/** Refusal of a foreign `upn` or a log method. Status 0 (local), so no "Required scopes" line. */
export const NOT_PERMITTED: MeetingInsightsError = Object.freeze(
  new MeetingInsightsError({
    code: "NOT_PERMITTED",
    status: 0,
    description: "not permitted in gateway mode",
  }),
);

/** Non-enumerable brand on every scoped API object (a spread copy loses it). */
export const SCOPED_API: unique symbol = Symbol("meeting-insights.scopedApi");

/** True only for an object returned by `createScopedApi` (own, branded property). */
export function isScopedApi(api: unknown): api is MeetingInsightsApi {
  if (typeof api !== "object" || api === null) return false;
  return Object.getOwnPropertyDescriptor(api, SCOPED_API)?.value === true;
}

export interface ScopedApiOptions {
  /** Shared across requests; entries are keyed per caller. */
  readonly cache: AccessCache;
  /** Receives the post-filter drop count (no emails or ids). */
  readonly logger?: Pick<Logger, "warn">;
}

/** Canonical email of an owner or participant; undefined (matches nobody) when malformed. */
function emailOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const email = (value as { email?: unknown }).email;
  return typeof email === "string" ? canonicalEmail(email) : undefined;
}

/**
 * Owner or participant, by canonical email. A recording with neither field, or a row that is
 * not an object, is not visible.
 */
function isVisibleTo(recording: Recording, caller: string): boolean {
  if (typeof recording !== "object" || recording === null) return false;
  if (emailOf(recording.meetingOwner) === caller) return true;
  const participants = recording.participants;
  return Array.isArray(participants) && participants.some((p) => emailOf(p) === caller);
}

function idsOf(items: unknown, into: Set<string>): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id === "string" && id !== "") into.add(id);
  }
}

/** Every `system*[].id` plus one nested level (`systemMeetingPrep[].systemMeetingPrep[].id`). */
function insightIdsOf(recording: Recording): Set<string> {
  const ids = new Set<string>();
  for (const [key, items] of Object.entries(recording)) {
    if (!key.startsWith("system") || !Array.isArray(items)) continue;
    idsOf(items, ids);
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      for (const [nestedKey, nested] of Object.entries(item as Record<string, unknown>)) {
        if (nestedKey.startsWith("system")) idsOf(nested, ids);
      }
    }
  }
  return ids;
}

function templateIdsOf(recording: Recording): Set<string> {
  const ids = new Set<string>();
  idsOf(recording.systemTemplates, ids);
  return ids;
}

const isNotFound = (error: unknown) =>
  error instanceof MeetingInsightsError && error.status === 404;

/**
 * A 2xx with an empty, `null` or non-object body is not a recording: NOT_FOUND, the same as
 * every other by-id failure (never a raw TypeError). Callers do not cache it as a decision.
 */
function requireRecording(body: unknown): Recording {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw NOT_FOUND;
  return body as Recording;
}

/** Runs an underlying call and maps any 404 to the fixed NOT_FOUND. */
async function hide404<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw isNotFound(error) ? NOT_FOUND : error;
  }
}

/**
 * Wraps `api` for one caller (email). Methods call `api` lazily, so the wrapper never holds
 * stale method references. The returned object is frozen and branded with `SCOPED_API`.
 */
export function createScopedApi(
  api: MeetingInsightsApi,
  callerEmail: string,
  options: ScopedApiOptions,
): MeetingInsightsApi {
  const caller = canonicalEmail(callerEmail);
  if (!caller) throw new Error("createScopedApi: a well-formed caller email is required");
  const { cache, logger } = options;

  const requireCaller = (upn: string) => {
    if (canonicalEmail(upn) !== caller) throw NOT_PERMITTED;
  };

  // Defence in depth: the user endpoints should only return the caller's recordings, but any row
  // the caller neither owns nor attends is dropped. pageRecord.totalCount/pagesCount are passed
  // through unchanged, so they may exceed the rows returned. A page that lost rows is marked, so
  // an allPages walk does not stop at a page holding only other users' recordings.
  const filterPage = (page: RecordingsPage): RecordingsPage => {
    // An empty, `null` or non-object body carries no rows: an empty page.
    if (typeof page !== "object" || page === null) return { recordings: [] };
    // Fail closed: without a `recordings` array nothing can be filtered, so no other key (a bare
    // array, `data`) is passed through.
    if (!Array.isArray(page.recordings)) return { pageRecord: page.pageRecord, recordings: [] };
    const visible = page.recordings.filter((r) => isVisibleTo(r, caller));
    const dropped = page.recordings.length - visible.length;
    const filtered: RecordingsPage = { ...page, recordings: visible };
    if (dropped > 0) {
      logger?.warn("gateway: dropped list rows the caller neither owns nor attends", { dropped });
      markRowsFiltered(filtered);
    }
    return filtered;
  };

  /** Fetches the recording and records the decision; throws NOT_FOUND on deny or 404. */
  const lookup = async (id: string): Promise<{ recording: Recording; entry: AccessEntry }> => {
    let body: unknown;
    try {
      body = await api.getRecording(id);
    } catch (error) {
      // Only a 404 is a decision; other failures (timeout, 5xx, 403) pass through uncached.
      if (isNotFound(error)) {
        cache.set(caller, id, { allowed: false });
        throw NOT_FOUND;
      }
      throw error;
    }
    const recording = requireRecording(body);
    if (!isVisibleTo(recording, caller)) {
      cache.set(caller, id, { allowed: false });
      throw NOT_FOUND;
    }
    // A renewed decision starts without id sets, so they are read again and never go stale.
    const entry: AccessEntry = { allowed: true };
    cache.set(caller, id, entry);
    return { recording, entry };
  };

  const assertAccess = async (id: string): Promise<AccessEntry> => {
    const cached = cache.get(caller, id);
    if (cached) {
      if (!cached.allowed) throw NOT_FOUND;
      return cached;
    }
    return (await lookup(id)).entry;
  };

  // Only `lookup` makes or renews a decision. The id sets are added to a live allow without
  // moving its expiry, so repeated insights calls cannot keep a removed participant allowed.
  const storeIds = (id: string, recording: Recording): AccessEntry => {
    const entry: AccessEntry = {
      allowed: true,
      insightIds: insightIdsOf(recording),
      templateIds: templateIdsOf(recording),
    };
    if (cache.get(caller, id)?.allowed) cache.update(caller, id, entry);
    return entry;
  };

  const insightsOf = async (id: string): Promise<Recording> =>
    requireRecording(await hide404(() => api.getRecordingWithInsights(id)));

  /** Access check plus the recording's insight/template id sets (fetched once, then cached). */
  const boundIds = async (id: string): Promise<AccessEntry> => {
    const entry = await assertAccess(id);
    if (entry.insightIds && entry.templateIds) return entry;
    return storeIds(id, await insightsOf(id));
  };

  const refuse = async (): Promise<never> => {
    throw NOT_PERMITTED;
  };

  const scoped: MeetingInsightsApi = {
    listRecordings: async (filters: RecordingFilters = {}) =>
      filterPage(await api.listUserRecordings(caller, filters)),
    listUserRecordings: async (upn, filters = {}) => {
      requireCaller(upn);
      return filterPage(await api.listUserRecordings(caller, filters));
    },
    listRecordingsWithInsights: async (filters: RecordingFilters = {}) =>
      filterPage(await api.listUserRecordingsWithInsights(caller, filters)),
    listUserRecordingsWithInsights: async (upn, filters = {}) => {
      requireCaller(upn);
      return filterPage(await api.listUserRecordingsWithInsights(caller, filters));
    },
    // Always a fresh fetch: the access lookup result is the answer (one underlying call).
    getRecording: async (id) => (await lookup(id)).recording,
    getRecordingWithInsights: async (id) => {
      await assertAccess(id);
      const recording = await insightsOf(id);
      storeIds(id, recording);
      return recording;
    },
    getInsightContent: async (id, insightId) => {
      if (!(await boundIds(id)).insightIds?.has(insightId)) throw NOT_FOUND;
      return hide404(() => api.getInsightContent(id, insightId));
    },
    getTemplateContent: async (id, templateId) => {
      if (!(await boundIds(id)).templateIds?.has(templateId)) throw NOT_FOUND;
      return hide404(() => api.getTemplateContent(id, templateId));
    },
    getTranscript: async (id) => {
      await assertAccess(id);
      return hide404(() => api.getTranscript(id));
    },
    probeTranscript: async (id) => {
      await assertAccess(id);
      return hide404(() => api.probeTranscript(id));
    },
    // Defence in depth: the log tools are not registered in gateway mode.
    getAuditLogs: refuse,
    getSystemActivityLogs: refuse,
    getApiActivityLogs: refuse,
  };
  Object.defineProperty(scoped, SCOPED_API, { value: true, enumerable: false });
  return Object.freeze(scoped);
}

/**
 * A branded API that refuses every method with NOT_PERMITTED and holds no reference to the real
 * client. Backs the anonymous discovery requests (unsigned `initialize`/`tools/list`), which must
 * not be able to reach any data.
 */
export function createDeniedApi(): MeetingInsightsApi {
  const refuse = async (): Promise<never> => {
    throw NOT_PERMITTED;
  };
  const denied: MeetingInsightsApi = {
    listRecordings: refuse,
    listUserRecordings: refuse,
    listRecordingsWithInsights: refuse,
    listUserRecordingsWithInsights: refuse,
    getRecording: refuse,
    getRecordingWithInsights: refuse,
    getInsightContent: refuse,
    getTemplateContent: refuse,
    getTranscript: refuse,
    probeTranscript: refuse,
    getAuditLogs: refuse,
    getSystemActivityLogs: refuse,
    getApiActivityLogs: refuse,
  };
  Object.defineProperty(denied, SCOPED_API, { value: true, enumerable: false });
  return Object.freeze(denied);
}

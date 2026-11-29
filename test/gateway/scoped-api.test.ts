import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MeetingInsightsError, parseErrorResponse, toToolError } from "../../src/api/errors.js";
import { collectPages, extractRecordings } from "../../src/api/paginate.js";
import type { Recording, RecordingsPage } from "../../src/api/types.js";
import { createAccessCache } from "../../src/gateway/access-cache.js";
import {
  createDeniedApi,
  createScopedApi,
  isScopedApi,
  NOT_FOUND,
  NOT_PERMITTED,
  SCOPED_API,
} from "../../src/gateway/scoped-api.js";
import type { MeetingInsightsApi } from "../../src/server.js";
import { memoryLogger } from "../helpers.js";

const CALLER = "alice@example.com";
const OTHER = "bob@example.com";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as T;
}

const BASE_RECORDING = fixture<Recording>("recording.json");
const BASE_INSIGHTS = fixture<Recording>("recording-insights.json");

function person(email: string) {
  return { userId: "00000000-0000-0000-0000-000000000000", displayName: "Someone", email };
}

/** A recording in the fixture's shape with the given owner and participants. */
function recording(id: string, owner?: string, participants?: string[]): Recording {
  const rec: Recording = { ...BASE_RECORDING, id };
  delete rec.meetingOwner;
  if (owner !== undefined) rec.meetingOwner = person(owner);
  if (participants !== undefined) rec.participants = participants.map(person);
  return rec;
}

/** The same recording with insights (fixture shape plus a nested meeting-prep entry). */
function withInsights(rec: Recording): Recording {
  return {
    ...BASE_INSIGHTS,
    ...rec,
    systemSummaries: [{ id: `sum_${rec.id}`, summaryType: "Bullets" }],
    systemActionItems: [{ id: `act_${rec.id}`, content: "Placeholder" }],
    systemMeetingPrep: [
      { id: `prep_${rec.id}`, systemMeetingPrep: [{ id: `prep_nested_${rec.id}` }] },
    ],
    systemTemplates: [{ id: `tpl_out_${rec.id}`, templateId: `tpl_lib_${rec.id}` }],
  };
}

function notFoundFromServer(): MeetingInsightsError {
  return parseErrorResponse(
    404,
    JSON.stringify({
      error: {
        code: "RESOURCE_NOT_FOUND",
        description: "Recording 'x' was not found",
        request_id: "req-123",
        timestamp: "2026-06-11T09:00:00Z",
      },
    }),
  );
}

interface Call {
  method: string;
  args: unknown[];
}

/** Fake underlying API over an in-memory store; records every call. */
function fakeApi(store: Recording[], listRows?: Recording[]) {
  const calls: Call[] = [];
  const byId = new Map(store.map((r) => [r.id!, r]));
  const lookup = (id: string): Recording => {
    const rec = byId.get(id);
    if (!rec) throw notFoundFromServer();
    return rec;
  };
  const page = (rows: Recording[]): RecordingsPage => ({
    pageRecord: { page: 0, pageSize: 10, pagesCount: 1, totalCount: rows.length },
    recordings: rows,
  });
  const record =
    <A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
    async (...args: A): Promise<Awaited<R>> => {
      calls.push({ method, args });
      return await fn(...args);
    };
  const api: MeetingInsightsApi = {
    listRecordings: record("listRecordings", () => page(listRows ?? store)),
    listUserRecordings: record("listUserRecordings", () => page(listRows ?? store)),
    listRecordingsWithInsights: record("listRecordingsWithInsights", () => page(listRows ?? store)),
    listUserRecordingsWithInsights: record("listUserRecordingsWithInsights", () =>
      page(listRows ?? store),
    ),
    getRecording: record("getRecording", (id: string) => lookup(id)),
    getRecordingWithInsights: record("getRecordingWithInsights", (id: string) =>
      withInsights(lookup(id)),
    ),
    getInsightContent: record("getInsightContent", (id: string, insightId: string) => {
      lookup(id);
      return { content: `insight ${insightId}`, contentType: "text/plain" as const };
    }),
    getTemplateContent: record("getTemplateContent", (id: string, templateId: string) => {
      lookup(id);
      return { content: `template ${templateId}`, contentType: "text/html" as const };
    }),
    getTranscript: record("getTranscript", (id: string) => {
      lookup(id);
      return "WEBVTT\n";
    }),
    probeTranscript: record("probeTranscript", (id: string) => {
      lookup(id);
      return 200;
    }),
    getAuditLogs: record("getAuditLogs", () => ({ data: [] })),
    getSystemActivityLogs: record("getSystemActivityLogs", () => ({ data: [] })),
    getApiActivityLogs: record("getApiActivityLogs", () => ({ data: [] })),
  };
  const methods = () => calls.map((c) => c.method);
  return { api, calls, methods };
}

const OWNED = recording("rec-owned", CALLER, [OTHER]);
const ATTENDED = recording("rec-attended", OTHER, ["carol@example.com", "Alice@Example.com"]);
const FOREIGN = recording("rec-foreign", OTHER, ["carol@example.com"]);
const BARE = recording("rec-bare");
const STORE = [OWNED, ATTENDED, FOREIGN, BARE];

function setup(store: Recording[] = STORE, listRows?: Recording[], caller = CALLER) {
  const fake = fakeApi(store, listRows);
  const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500 });
  const logger = memoryLogger();
  const scoped = createScopedApi(fake.api, caller, { cache, logger });
  return { ...fake, cache, logger, scoped };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

const NOT_FOUND_TEXT = "RESOURCE_NOT_FOUND (HTTP 404): not found";
const NOT_PERMITTED_TEXT = "NOT_PERMITTED: not permitted in gateway mode";
const SCOPES = ["extapi/recordings.read"];

describe("fixed errors", () => {
  it("NOT_FOUND has no request id or timestamp", () => {
    expect(NOT_FOUND).toBeInstanceOf(MeetingInsightsError);
    expect(NOT_FOUND.code).toBe("RESOURCE_NOT_FOUND");
    expect(NOT_FOUND.status).toBe(404);
    expect(NOT_FOUND.description).toBe("not found");
    expect(NOT_FOUND.requestId).toBeUndefined();
    expect(NOT_FOUND.timestamp).toBeUndefined();
    expect(toToolError(NOT_FOUND, SCOPES)).toBe(NOT_FOUND_TEXT);
  });

  it("NOT_PERMITTED is a local status-0 error without a scopes line", () => {
    expect(NOT_PERMITTED.code).toBe("NOT_PERMITTED");
    expect(NOT_PERMITTED.status).toBe(0);
    expect(toToolError(NOT_PERMITTED, SCOPES)).toBe(NOT_PERMITTED_TEXT);
  });
});

describe("brand", () => {
  it("marks the scoped API with a non-enumerable symbol", () => {
    const { scoped, api } = setup();
    expect(isScopedApi(scoped)).toBe(true);
    expect(isScopedApi(api)).toBe(false);
    expect(isScopedApi(undefined)).toBe(false);
    expect(Object.keys(scoped)).not.toContain(String(SCOPED_API));
    expect(Object.getOwnPropertyDescriptor(scoped, SCOPED_API)?.enumerable).toBe(false);
  });

  it("a spread copy is not branded", () => {
    const { scoped } = setup();
    expect(isScopedApi({ ...scoped })).toBe(false);
  });

  it("implements every method of the underlying API", () => {
    const { scoped, api } = setup();
    expect(Object.keys(scoped).sort()).toEqual(Object.keys(api).sort());
  });

  it("is frozen", () => {
    const { scoped } = setup();
    expect(Object.isFrozen(scoped)).toBe(true);
  });

  it.each(["mi\u212Ae@example.com", "alice@example.com\uFEFF", "\talice@example.com", "alice"])(
    "refuses a malformed caller %j",
    (caller) => {
      const { api } = fakeApi(STORE);
      const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
      expect(() => createScopedApi(api, caller, { cache })).toThrow();
    },
  );

  it("refuses an empty caller", () => {
    const { api } = fakeApi(STORE);
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 10 });
    expect(() => createScopedApi(api, "  ", { cache })).toThrow();
  });
});

describe("denied API", () => {
  it("is branded, frozen and has every method of the scoped API", () => {
    const denied = createDeniedApi();
    const { scoped } = setup();
    expect(isScopedApi(denied)).toBe(true);
    expect(Object.isFrozen(denied)).toBe(true);
    expect(Object.keys(denied).sort()).toEqual(Object.keys(scoped).sort());
  });

  it("refuses every method with NOT_PERMITTED", async () => {
    const denied = createDeniedApi() as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of Object.keys(denied)) {
      await expect(Promise.resolve().then(() => denied[name]!("x", "y"))).rejects.toBe(
        NOT_PERMITTED,
      );
    }
  });
});

describe("lists", () => {
  const FILTERS = { from: "2026-06-01T00:00:00Z", limit: 50, ownersUpns: ["x@example.com"] };

  it("listRecordings goes to the user endpoint with the caller and the filters", async () => {
    const { scoped, calls } = setup();
    await scoped.listRecordings(FILTERS);
    expect(calls).toEqual([{ method: "listUserRecordings", args: [CALLER, FILTERS] }]);
  });

  it("listRecordingsWithInsights goes to the user insights endpoint", async () => {
    const { scoped, calls } = setup();
    await scoped.listRecordingsWithInsights(FILTERS);
    expect(calls).toEqual([{ method: "listUserRecordingsWithInsights", args: [CALLER, FILTERS] }]);
  });

  it("listRecordings without filters still uses the user endpoint", async () => {
    const { scoped, calls } = setup();
    await scoped.listRecordings();
    expect(calls).toEqual([{ method: "listUserRecordings", args: [CALLER, {}] }]);
  });

  it("drops foreign and bare rows, keeps owned and attended, and counts the drops", async () => {
    const { scoped, logger } = setup();
    const result = await scoped.listRecordings();
    expect(result.recordings?.map((r) => r.id)).toEqual(["rec-owned", "rec-attended"]);
    // Page metadata is passed through unchanged.
    expect(result.pageRecord?.totalCount).toBe(4);
    const warn = logger.lines.filter((l) => l.startsWith("warn"));
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('"dropped":2');
    expect(warn[0]).not.toContain("@example.com");
    expect(warn[0]).not.toContain("rec-");
  });

  it("a page-by-page walk continues past a page that holds only foreign rows", async () => {
    const { scoped, api } = setup();
    const pages: Recording[][] = [[OWNED, FOREIGN], [FOREIGN, BARE], [ATTENDED]];
    const requested: unknown[] = [];
    api.listUserRecordings = async (_upn, filters = {}) => {
      requested.push(filters.page);
      const page = filters.page ?? 0;
      return {
        pageRecord: {
          page,
          pageSize: 2,
          pagesCount: pages.length,
          totalCount: 5,
          nextPage: page + 1 < pages.length ? "https://api.example.com/next" : null,
        },
        recordings: pages[page] ?? [],
      };
    };
    const out = await collectPages({
      fetchPage: (page) => scoped.listRecordings({ page }),
      startPage: 0,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(requested).toEqual([0, 1, 2]);
    expect(out.items.map((r) => r.id)).toEqual(["rec-owned", "rec-attended"]);
    expect(out.truncated).toBe(false);
  });

  it("a page the server sent empty still ends the walk", async () => {
    const { scoped, api } = setup();
    const requested: unknown[] = [];
    api.listUserRecordings = async (_upn, filters = {}) => {
      requested.push(filters.page);
      return {
        pageRecord: {
          page: filters.page ?? 0,
          pageSize: 2,
          pagesCount: 3,
          totalCount: 5,
          nextPage: "https://api.example.com/next",
        },
        recordings: [],
      };
    };
    const out = await collectPages({
      fetchPage: (page) => scoped.listRecordings({ page }),
      startPage: 0,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(requested).toEqual([0]);
    expect(out.items).toEqual([]);
  });

  it("does not log when nothing is dropped", async () => {
    const { scoped, logger } = setup(STORE, [OWNED, ATTENDED]);
    const result = await scoped.listRecordingsWithInsights();
    expect(result.recordings).toHaveLength(2);
    expect(logger.lines).toEqual([]);
  });

  // The second-line filter fails closed: rows it cannot find are never passed through.
  it.each([
    ["no recordings field", { pageRecord: { page: 0, totalCount: 1 } }],
    ["recordings that is not an array", { pageRecord: { page: 0, totalCount: 1 }, recordings: {} }],
    ["rows under another key", { pageRecord: { page: 0, totalCount: 1 }, data: [FOREIGN] }],
  ])("a list body with %s keeps pageRecord and has no rows", async (_label, body) => {
    const { scoped, api } = setup();
    api.listUserRecordings = async () => body as never;
    const result = await scoped.listRecordings();
    expect(result).toEqual({ pageRecord: { page: 0, totalCount: 1 }, recordings: [] });
    expect(JSON.stringify(result)).not.toContain(FOREIGN.id);
  });

  it("a bare array body is an empty page, never the unfiltered rows", async () => {
    const { scoped, api } = setup();
    api.listUserRecordings = async () => [FOREIGN, OWNED] as never;
    const result = await scoped.listRecordings();
    expect(result.recordings).toEqual([]);
    expect(Array.isArray(result)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FOREIGN.id);
  });

  it("drops rows that are not objects instead of throwing", async () => {
    const { scoped, api, logger } = setup();
    api.listUserRecordings = async () =>
      ({ recordings: [null, OWNED, "text", 42, undefined, [OWNED]] }) as never;
    const result = await scoped.listRecordings();
    expect(result.recordings).toEqual([OWNED]);
    expect(logger.lines.some((l) => l.startsWith("warn ") && l.includes('"dropped":5'))).toBe(true);
  });

  // A 2xx with an empty or `null` body reaches the scoped API as undefined/null.
  it.each([null, undefined, "", "text", 42])("a list body %j is an empty page", async (body) => {
    const { scoped, api } = setup();
    api.listUserRecordings = async () => body as never;
    api.listUserRecordingsWithInsights = async () => body as never;
    await expect(scoped.listRecordings()).resolves.toEqual({ recordings: [] });
    await expect(scoped.listUserRecordings(CALLER)).resolves.toEqual({ recordings: [] });
    await expect(scoped.listRecordingsWithInsights()).resolves.toEqual({ recordings: [] });
  });

  it("drops rows whose emails are not strings", async () => {
    const odd: Recording = {
      ...recording("rec-odd"),
      meetingOwner: { email: 42 },
      participants: [null, "alice@example.com", { email: null }],
    };
    const { scoped } = setup(STORE, [odd, OWNED]);
    const result = await scoped.listRecordings();
    expect(result.recordings?.map((r) => r.id)).toEqual(["rec-owned"]);
  });

  it.each(["alice@example.com", "ALICE@example.COM", " Alice@Example.com "])(
    "listUserRecordings with upn %j = caller is allowed",
    async (upn) => {
      const { scoped, calls } = setup();
      const result = await scoped.listUserRecordings(upn, FILTERS);
      expect(calls).toEqual([{ method: "listUserRecordings", args: [CALLER, FILTERS] }]);
      expect(result.recordings?.map((r) => r.id)).toEqual(["rec-owned", "rec-attended"]);
    },
  );

  it.each(["alic\u212A@example.com", "alice@example.com\uFEFF", "\u00A0alice@example.com"])(
    "listUserRecordings with a look-alike upn %j is refused",
    async (upn) => {
      // The caller is alick@/alice@: none of these may fold onto it.
      for (const caller of ["alick@example.com", CALLER]) {
        const { scoped, calls } = setup(STORE, undefined, caller);
        expect(await rejection(scoped.listUserRecordings(upn, FILTERS))).toBe(NOT_PERMITTED);
        expect(calls).toEqual([]);
      }
    },
  );

  it("does not show a recording whose participant email only looks like the caller", async () => {
    const lookalike = recording("rec-lookalike", OTHER, [
      "alic\u212A@example.com",
      "alick@example.com\uFEFF",
    ]);
    const { scoped } = setup([lookalike], undefined, "alick@example.com");
    expect((await scoped.listRecordings()).recordings).toEqual([]);
    expect(await rejection(scoped.getRecording("rec-lookalike"))).toBe(NOT_FOUND);
  });

  it("listUserRecordingsWithInsights with upn = caller is allowed", async () => {
    const { scoped, calls } = setup();
    await scoped.listUserRecordingsWithInsights("ALICE@EXAMPLE.COM");
    expect(calls).toEqual([{ method: "listUserRecordingsWithInsights", args: [CALLER, {}] }]);
  });

  it.each(["listUserRecordings", "listUserRecordingsWithInsights"] as const)(
    "%s with another upn is refused without calling the API",
    async (method) => {
      const { scoped, calls } = setup();
      const error = await rejection(scoped[method](OTHER, FILTERS));
      expect(error).toBe(NOT_PERMITTED);
      expect(toToolError(error, SCOPES)).toBe(NOT_PERMITTED_TEXT);
      expect(toToolError(error, SCOPES)).not.toContain("Required scopes");
      expect(calls).toEqual([]);
    },
  );
});

describe("by-id access", () => {
  it("owner is allowed", async () => {
    const { scoped } = setup();
    await expect(scoped.getRecording("rec-owned")).resolves.toEqual(OWNED);
  });

  it("participant is allowed (case-insensitive)", async () => {
    const { scoped } = setup();
    await expect(scoped.getRecording("rec-attended")).resolves.toEqual(ATTENDED);
  });

  it("owner match is case-insensitive", async () => {
    const rec = recording("rec-upper", "ALICE@EXAMPLE.COM");
    const { scoped } = setup([rec]);
    await expect(scoped.getRecording("rec-upper")).resolves.toEqual(rec);
  });

  it("neither owner nor participant is NOT_FOUND", async () => {
    const { scoped } = setup();
    expect(await rejection(scoped.getRecording("rec-foreign"))).toBe(NOT_FOUND);
  });

  it("missing meetingOwner and participants is NOT_FOUND", async () => {
    const { scoped } = setup();
    expect(await rejection(scoped.getRecording("rec-bare"))).toBe(NOT_FOUND);
  });

  it("getRecording makes exactly one underlying call", async () => {
    const { scoped, methods } = setup();
    await scoped.getRecording("rec-owned");
    expect(methods()).toEqual(["getRecording"]);
  });

  it("a real 404 renders exactly like a denial", async () => {
    const { scoped } = setup();
    const missing = await rejection(scoped.getRecording("rec-missing"));
    const denied = await rejection(scoped.getRecording("rec-foreign"));
    expect(missing).toBe(NOT_FOUND);
    expect(toToolError(missing, SCOPES)).toBe(toToolError(denied, SCOPES));
    expect(toToolError(missing, SCOPES)).toBe(NOT_FOUND_TEXT);
    expect(toToolError(missing, SCOPES)).not.toContain("request_id");
  });

  it("other lookup errors pass through unchanged and are not cached", async () => {
    const { scoped, api, methods } = setup();
    const boom = new MeetingInsightsError({ code: "TIMEOUT", status: 0, description: "slow" });
    const original = api.getRecording;
    let fail = true;
    api.getRecording = async (id) => {
      if (fail) throw boom;
      return original(id);
    };
    expect(await rejection(scoped.getTranscript("rec-owned"))).toBe(boom);
    fail = false;
    await expect(scoped.getTranscript("rec-owned")).resolves.toBe("WEBVTT\n");
    expect(methods()).toEqual(["getRecording", "getTranscript"]);
  });

  it("a 404 from an allowed by-id call is the fixed NOT_FOUND", async () => {
    const { scoped, api } = setup();
    api.getTranscript = async () => {
      throw notFoundFromServer();
    };
    expect(await rejection(scoped.getTranscript("rec-owned"))).toBe(NOT_FOUND);
  });

  it("non-404 errors from an allowed by-id call pass through", async () => {
    const { scoped, api } = setup();
    const err = new MeetingInsightsError({
      code: "INTERNAL_SERVER_ERROR",
      status: 500,
      description: "x",
    });
    api.probeTranscript = async () => {
      throw err;
    };
    expect(await rejection(scoped.probeTranscript("rec-owned"))).toBe(err);
  });

  it("getTranscript and probeTranscript work for an allowed recording", async () => {
    const { scoped } = setup();
    await expect(scoped.getTranscript("rec-attended")).resolves.toBe("WEBVTT\n");
    await expect(scoped.probeTranscript("rec-attended")).resolves.toBe(200);
  });

  it("getRecordingWithInsights works for an allowed recording", async () => {
    const { scoped, methods } = setup();
    const result = await scoped.getRecordingWithInsights("rec-owned");
    expect(result.id).toBe("rec-owned");
    expect(methods()).toEqual(["getRecording", "getRecordingWithInsights"]);
  });

  it.each([
    ["getTranscript", (s: MeetingInsightsApi, id: string) => s.getTranscript(id)],
    ["probeTranscript", (s: MeetingInsightsApi, id: string) => s.probeTranscript(id)],
    [
      "getRecordingWithInsights",
      (s: MeetingInsightsApi, id: string) => s.getRecordingWithInsights(id),
    ],
    [
      "getInsightContent",
      (s: MeetingInsightsApi, id: string) => s.getInsightContent(id, `sum_${id}`),
    ],
    [
      "getTemplateContent",
      (s: MeetingInsightsApi, id: string) => s.getTemplateContent(id, `tpl_out_${id}`),
    ],
  ] as const)("%s: denied and missing never reach the by-id call", async (_name, call) => {
    for (const id of ["rec-foreign", "rec-bare", "rec-missing"]) {
      const { scoped, methods } = setup();
      const error = await rejection(call(scoped, id));
      expect(error).toBe(NOT_FOUND);
      expect(methods()).toEqual(["getRecording"]);
    }
  });

  it("caches the access decision for the caller (allow and deny)", async () => {
    const { scoped, methods } = setup();
    await scoped.getTranscript("rec-owned");
    await scoped.probeTranscript("rec-owned");
    await rejection(scoped.getTranscript("rec-foreign"));
    await rejection(scoped.probeTranscript("rec-foreign"));
    await rejection(scoped.getTranscript("rec-missing"));
    await rejection(scoped.getTranscript("rec-missing"));
    expect(methods()).toEqual([
      "getRecording",
      "getTranscript",
      "probeTranscript",
      "getRecording",
      "getRecording",
    ]);
  });

  it("getRecording always fetches but refreshes the cache entry", async () => {
    const { scoped, methods } = setup();
    await scoped.getRecording("rec-owned");
    await scoped.getRecording("rec-owned");
    await scoped.getTranscript("rec-owned");
    expect(methods()).toEqual(["getRecording", "getRecording", "getTranscript"]);
  });

  it("a cached deny is still NOT_FOUND from getRecording only after a fresh lookup", async () => {
    const { scoped, methods } = setup();
    await rejection(scoped.getRecording("rec-foreign"));
    expect(await rejection(scoped.getRecording("rec-foreign"))).toBe(NOT_FOUND);
    expect(methods()).toEqual(["getRecording", "getRecording"]);
  });

  it("another caller sharing the cache does not reuse the decision", async () => {
    const fake = fakeApi(STORE);
    const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500 });
    const alice = createScopedApi(fake.api, CALLER, { cache });
    const bob = createScopedApi(fake.api, "dave@example.com", { cache });
    await alice.getTranscript("rec-owned");
    expect(await rejection(bob.getTranscript("rec-owned"))).toBe(NOT_FOUND);
    expect(fake.methods()).toEqual(["getRecording", "getTranscript", "getRecording"]);
  });

  it("normalizes the caller (trim, lower case)", async () => {
    const { scoped, calls } = setup(STORE, undefined, "  Alice@Example.COM ");
    await scoped.listRecordings();
    expect(calls[0]!.args[0]).toBe(CALLER);
    await expect(scoped.getRecording("rec-owned")).resolves.toEqual(OWNED);
  });
});

describe("insight and template binding", () => {
  it.each(["sum_rec-owned", "act_rec-owned", "prep_rec-owned", "prep_nested_rec-owned"])(
    "insight id %s of this recording is accepted",
    async (insightId) => {
      const { scoped, calls } = setup();
      await expect(scoped.getInsightContent("rec-owned", insightId)).resolves.toEqual({
        content: `insight ${insightId}`,
        contentType: "text/plain",
      });
      expect(calls.at(-1)).toEqual({ method: "getInsightContent", args: ["rec-owned", insightId] });
    },
  );

  it("an insight id of another (also allowed) recording is NOT_FOUND", async () => {
    const { scoped, methods } = setup();
    expect(await rejection(scoped.getInsightContent("rec-owned", "sum_rec-attended"))).toBe(
      NOT_FOUND,
    );
    expect(methods()).not.toContain("getInsightContent");
  });

  it("an unknown insight id is NOT_FOUND and renders like a missing recording", async () => {
    const { scoped } = setup();
    const error = await rejection(scoped.getInsightContent("rec-owned", "nope"));
    expect(toToolError(error, SCOPES)).toBe(NOT_FOUND_TEXT);
  });

  it("template id must be a systemTemplates[].id", async () => {
    const { scoped } = setup();
    await expect(scoped.getTemplateContent("rec-owned", "tpl_out_rec-owned")).resolves.toEqual({
      content: "template tpl_out_rec-owned",
      contentType: "text/html",
    });
  });

  it("the templateId field is not accepted as a template id", async () => {
    const { scoped, methods } = setup();
    expect(await rejection(scoped.getTemplateContent("rec-owned", "tpl_lib_rec-owned"))).toBe(
      NOT_FOUND,
    );
    expect(methods()).not.toContain("getTemplateContent");
  });

  it("an insight id is not accepted as a template id", async () => {
    const { scoped } = setup();
    expect(await rejection(scoped.getTemplateContent("rec-owned", "sum_rec-owned"))).toBe(
      NOT_FOUND,
    );
  });

  it("a template id of another recording is NOT_FOUND", async () => {
    const { scoped } = setup();
    expect(await rejection(scoped.getTemplateContent("rec-owned", "tpl_out_rec-attended"))).toBe(
      NOT_FOUND,
    );
  });

  it("caches the id sets: a second content call makes no extra lookups", async () => {
    const { scoped, methods } = setup();
    await scoped.getInsightContent("rec-owned", "sum_rec-owned");
    await scoped.getInsightContent("rec-owned", "act_rec-owned");
    await scoped.getTemplateContent("rec-owned", "tpl_out_rec-owned");
    expect(methods()).toEqual([
      "getRecording",
      "getRecordingWithInsights",
      "getInsightContent",
      "getInsightContent",
      "getTemplateContent",
    ]);
  });

  it("getRecordingWithInsights fills the id sets for later content calls", async () => {
    const { scoped, methods } = setup();
    await scoped.getRecordingWithInsights("rec-owned");
    await scoped.getInsightContent("rec-owned", "sum_rec-owned");
    expect(methods()).toEqual(["getRecording", "getRecordingWithInsights", "getInsightContent"]);
  });

  it.each([null, undefined, "", "text", 42, []])(
    "a recording body %j is NOT_FOUND on every by-id path and is not cached",
    async (body) => {
      const { scoped, api, cache } = setup();
      api.getRecording = async () => body as never;
      for (const attempt of [
        () => scoped.getRecording("rec-owned"),
        () => scoped.getRecordingWithInsights("rec-owned"),
        () => scoped.getInsightContent("rec-owned", "sum_rec-owned"),
        () => scoped.getTemplateContent("rec-owned", "tpl_out_rec-owned"),
        () => scoped.getTranscript("rec-owned"),
        () => scoped.probeTranscript("rec-owned"),
      ]) {
        expect(await rejection(attempt())).toBe(NOT_FOUND);
      }
      // Not a decision about the caller: the next request asks again.
      expect(cache.get(CALLER, "rec-owned")).toBeUndefined();
    },
  );

  it.each([null, undefined, "", "text", 42, []])(
    "an insights body %j is NOT_FOUND and caches no id sets",
    async (body) => {
      const { scoped, api, cache } = setup();
      api.getRecordingWithInsights = async () => body as never;
      expect(await rejection(scoped.getRecordingWithInsights("rec-owned"))).toBe(NOT_FOUND);
      expect(await rejection(scoped.getInsightContent("rec-owned", "sum_rec-owned"))).toBe(
        NOT_FOUND,
      );
      expect(await rejection(scoped.getTemplateContent("rec-owned", "tpl_out_rec-owned"))).toBe(
        NOT_FOUND,
      );
      expect(cache.get(CALLER, "rec-owned")).toEqual({ allowed: true });
    },
  );

  it("a renewed decision does not carry the old id sets: a new insight id is served", async () => {
    const { scoped, api } = setup();
    await scoped.getInsightContent("rec-owned", "sum_rec-owned");
    // The recording gains an insight and a template after the id sets were cached.
    api.getRecordingWithInsights = async (id) => {
      const rec = withInsights(recording(id, CALLER));
      return {
        ...rec,
        systemSummaries: [...(rec.systemSummaries as object[]), { id: "sum_new" }],
        systemTemplates: [...(rec.systemTemplates as object[]), { id: "tpl_new" }],
      } as Recording;
    };
    // Still inside the TTL: the stale sets refuse the new ids.
    expect(await rejection(scoped.getInsightContent("rec-owned", "sum_new"))).toBe(NOT_FOUND);

    // get_recording renews the decision; the id sets are fetched again on the next content call.
    await scoped.getRecording("rec-owned");
    await expect(scoped.getInsightContent("rec-owned", "sum_new")).resolves.toMatchObject({
      content: "insight sum_new",
    });
    await expect(scoped.getTemplateContent("rec-owned", "tpl_new")).resolves.toMatchObject({
      content: "template tpl_new",
    });
  });

  describe("revocation: the allow decision is never re-armed without an ownership lookup", () => {
    /** A scoped API over one attended recording, with a controllable clock and store. */
    function revocable() {
      let t = 1_000_000;
      let current = recording("rec-live", OTHER, [CALLER]);
      const fake = fakeApi([]);
      const serve = (id: string): Recording => {
        if (id !== "rec-live") throw notFoundFromServer();
        return current;
      };
      const calls: string[] = [];
      fake.api.getRecording = async (id) => {
        calls.push("getRecording");
        return serve(id);
      };
      fake.api.getRecordingWithInsights = async (id) => {
        calls.push("getRecordingWithInsights");
        return withInsights(serve(id));
      };
      fake.api.getTranscript = async (id) => {
        serve(id);
        return "WEBVTT\n";
      };
      fake.api.getInsightContent = async (id, insightId) => {
        serve(id);
        return { content: `insight ${insightId}`, contentType: "text/plain" as const };
      };
      const cache = createAccessCache({ ttlMs: 60_000, maxEntries: 500, now: () => t });
      const scoped = createScopedApi(fake.api, CALLER, { cache });
      return {
        scoped,
        calls,
        advance: (ms: number) => void (t += ms),
        removeCaller: () => void (current = recording("rec-live", OTHER, ["carol@example.com"])),
      };
    }

    it("insights calls under the TTL apart do not keep a removed participant allowed", async () => {
      const { scoped, calls, advance, removeCaller } = revocable();
      await scoped.getRecordingWithInsights("rec-live");
      removeCaller();
      // 45 s after the decision: still inside its TTL, no new lookup.
      advance(45_000);
      await expect(scoped.getRecordingWithInsights("rec-live")).resolves.toBeDefined();
      // 90 s after the decision: the insights call above must not have re-armed it.
      advance(45_000);
      calls.length = 0;
      expect(await rejection(scoped.getRecordingWithInsights("rec-live"))).toBe(NOT_FOUND);
      expect(calls).toEqual(["getRecording"]);
      expect(await rejection(scoped.getTranscript("rec-live"))).toBe(NOT_FOUND);
      expect(await rejection(scoped.getInsightContent("rec-live", "sum_rec-live"))).toBe(NOT_FOUND);
    });

    it("content calls do not re-arm the decision either", async () => {
      const { scoped, calls, advance, removeCaller } = revocable();
      await scoped.getTranscript("rec-live");
      removeCaller();
      advance(45_000);
      // Fills the id sets (one insights fetch) inside the TTL.
      await scoped.getInsightContent("rec-live", "sum_rec-live");
      advance(45_000);
      calls.length = 0;
      expect(await rejection(scoped.getInsightContent("rec-live", "sum_rec-live"))).toBe(NOT_FOUND);
      expect(calls).toEqual(["getRecording"]);
    });

    it("a still-legitimate caller is re-verified after the TTL, never falsely denied", async () => {
      const { scoped, calls, advance } = revocable();
      for (let i = 0; i < 6; i += 1) {
        await expect(scoped.getRecordingWithInsights("rec-live")).resolves.toBeDefined();
        advance(45_000);
      }
      // Decisions at 0, 90, 180 s: one ownership lookup per TTL window, not one per call.
      expect(calls.filter((c) => c === "getRecording")).toHaveLength(3);
      await expect(scoped.getInsightContent("rec-live", "sum_rec-live")).resolves.toBeDefined();
    });

    it("an insights response does not overwrite a deny recorded meanwhile", async () => {
      const { scoped, removeCaller } = revocable();
      await scoped.getTranscript("rec-live");
      removeCaller();
      const pending = scoped.getRecordingWithInsights("rec-live");
      // getRecording always re-verifies: it records the deny while the insights fetch is open.
      expect(await rejection(scoped.getRecording("rec-live"))).toBe(NOT_FOUND);
      await pending;
      expect(await rejection(scoped.getTranscript("rec-live"))).toBe(NOT_FOUND);
    });
  });

  it("uses the fixture's own ids (systemSummaries, systemTemplates)", async () => {
    const rec = BASE_INSIGHTS;
    const { scoped, api } = setup([recording(rec.id!, OTHER, [CALLER])]);
    api.getRecordingWithInsights = async () => rec;
    await expect(scoped.getInsightContent(rec.id!, "sum_5c1a2b3d")).resolves.toBeDefined();
    await expect(scoped.getTemplateContent(rec.id!, "tpl_out_1")).resolves.toBeDefined();
    expect(await rejection(scoped.getTemplateContent(rec.id!, "tpl_lib_1"))).toBe(NOT_FOUND);
  });

  it("ignores non-string and malformed system entries", async () => {
    const { scoped, api } = setup();
    api.getRecordingWithInsights = async () => ({
      ...OWNED,
      systemSummaries: [null, { id: 7 }, "x", { id: "ok" }],
      systemActionItems: "not-an-array",
      systemMeetingPrep: [{ systemMeetingPrep: "nope" }, { systemMeetingPrep: [{ id: "deep" }] }],
      notSystem: [{ id: "hidden" }],
    });
    await expect(scoped.getInsightContent("rec-owned", "ok")).resolves.toBeDefined();
    await expect(scoped.getInsightContent("rec-owned", "deep")).resolves.toBeDefined();
    expect(await rejection(scoped.getInsightContent("rec-owned", "7"))).toBe(NOT_FOUND);
    expect(await rejection(scoped.getInsightContent("rec-owned", "hidden"))).toBe(NOT_FOUND);
  });
});

describe("log methods", () => {
  it.each([
    ["getAuditLogs", (s: MeetingInsightsApi) => s.getAuditLogs({ from: "2026-06-01T00:00:00Z" })],
    [
      "getSystemActivityLogs",
      (s: MeetingInsightsApi) => s.getSystemActivityLogs({ from: "2026-06-01T00:00:00Z" }),
    ],
    ["getApiActivityLogs", (s: MeetingInsightsApi) => s.getApiActivityLogs()],
  ] as const)("%s is always refused without calling the API", async (_name, call) => {
    const { scoped, calls } = setup();
    const error = await rejection(call(scoped));
    expect(error).toBe(NOT_PERMITTED);
    expect(toToolError(error, SCOPES)).toBe(NOT_PERMITTED_TEXT);
    expect(calls).toEqual([]);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  collectPages,
  extractActivityLogs,
  extractAuditLogs,
  extractRecordings,
  markRowsFiltered,
  MAX_PAGES,
} from "../../src/api/paginate.js";
import type { ActivityLogsPage, AuditLogsPage, RecordingsPage } from "../../src/api/types.js";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as T;
}

const recordingsBase = fixture<RecordingsPage>("recordings-list.json");
const auditBase = fixture<AuditLogsPage>("audit-logs.json");
const activityBase = fixture<ActivityLogsPage>("api-activity-logs.json");

const NEXT_URL = "https://evil.example.com/next";

/** A recordings page `page` (0-based) of `pagesCount`, holding `count` items. */
function recordingsPage(page: number, pagesCount: number, count: number, nextPage?: string | null) {
  const item = recordingsBase.recordings![0]!;
  return {
    ...recordingsBase,
    pageRecord: {
      ...recordingsBase.pageRecord!,
      page,
      pagesCount,
      nextPage: nextPage === undefined ? (page + 1 < pagesCount ? NEXT_URL : null) : nextPage,
    },
    recordings: Array.from({ length: count }, (_, i) => ({ ...item, id: `rec-${page}-${i}` })),
  } satisfies RecordingsPage;
}

/** A live audit page `page` (1-based, top-level data) of `pagesCount`, holding `count` items. */
function auditPage(page: number, pagesCount: number, count: number, nextPage?: string | null) {
  const item = auditBase.data![0]!;
  return {
    ...auditBase,
    page,
    pagesCount,
    nextPage: nextPage === undefined ? (page < pagesCount ? NEXT_URL : null) : nextPage,
    data: Array.from({ length: count }, (_, i) => ({ ...item, id: `aud-${page}-${i}` })),
  } satisfies AuditLogsPage;
}

/** The published spec's audit shape (pageRecord + userActivityLogs, 0-based), kept as a fallback. */
const SPEC_AUDIT_PAGE: AuditLogsPage = {
  userActivityLogs: [{ activity: "Login", item: "Meeting Page" }],
  pageRecord: {
    page: 0,
    pageSize: 100,
    nextPage: NEXT_URL,
    previousPage: null,
    pagesCount: 92,
    totalCount: 9111,
  },
};

/** An activity-log page `page` (1-based) of `pagesCount`, holding `count` items. */
function activityPage(page: number, pagesCount: number, count: number, nextPage?: string | null) {
  const item = activityBase.data![0]!;
  return {
    ...activityBase,
    page,
    pagesCount,
    nextPage: nextPage === undefined ? (page < pagesCount ? NEXT_URL : null) : nextPage,
    data: Array.from({ length: count }, (_, i) => ({ ...item, id: `act-${page}-${i}` })),
  } satisfies ActivityLogsPage;
}

/** fetchPage mock serving pages from `pages` keyed by page number. */
function pager<T>(pages: Record<number, T>) {
  return vi.fn(async (page: number): Promise<T> => {
    const body = pages[page];
    if (body === undefined) throw new Error(`unexpected page ${page}`);
    return body;
  });
}

describe("extract functions", () => {
  it("extractRecordings reads pageRecord + recordings", () => {
    expect(extractRecordings(recordingsBase)).toEqual({
      items: recordingsBase.recordings,
      page: 0,
      pagesCount: 38,
      nextPage: recordingsBase.pageRecord!.nextPage,
    });
  });

  it("extractAuditLogs reads the live top-level data + page metadata", () => {
    expect(extractAuditLogs(auditBase)).toEqual({
      items: auditBase.data,
      page: 1,
      pagesCount: 92,
      nextPage: auditBase.nextPage,
    });
  });

  it("extractAuditLogs still accepts the published spec's pageRecord + userActivityLogs", () => {
    expect(extractAuditLogs(SPEC_AUDIT_PAGE)).toEqual({
      items: SPEC_AUDIT_PAGE.userActivityLogs,
      page: 0,
      pagesCount: 92,
      nextPage: NEXT_URL,
    });
  });

  it("extractAuditLogs prefers top-level data when both shapes are present", () => {
    const both: AuditLogsPage = { ...SPEC_AUDIT_PAGE, ...auditBase };
    expect(extractAuditLogs(both).items).toBe(auditBase.data);
    expect(extractAuditLogs(both).page).toBe(1);
  });

  it("extractActivityLogs reads top-level data + page metadata", () => {
    expect(extractActivityLogs(activityBase)).toEqual({
      items: activityBase.data,
      page: 1,
      pagesCount: 301,
      nextPage: activityBase.nextPage,
    });
  });

  it("missing arrays and metadata become empty items and undefined fields", () => {
    expect(extractRecordings({})).toEqual({
      items: [],
      page: undefined,
      pagesCount: undefined,
      nextPage: undefined,
    });
    expect(extractAuditLogs({}).items).toEqual([]);
    // An empty 2xx body parses to undefined and a JSON `null` body to null.
    for (const body of [undefined, null]) {
      const empty = { items: [], page: undefined, pagesCount: undefined, nextPage: undefined };
      expect(extractRecordings(body)).toEqual(empty);
      expect(extractAuditLogs(body)).toEqual(empty);
      expect(extractActivityLogs(body)).toEqual(empty);
    }
    expect(extractActivityLogs({}).items).toEqual([]);
  });
});

describe("collectPages walking", () => {
  it("walks 0-based recordings pages from the start page until pagesCount", async () => {
    const fetchPage = pager({
      0: recordingsPage(0, 3, 2),
      1: recordingsPage(1, 3, 2),
      2: recordingsPage(2, 3, 1),
    });
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([0, 1, 2]);
    expect(out.items.map((r) => r.id)).toEqual([
      "rec-0-0",
      "rec-0-1",
      "rec-1-0",
      "rec-1-1",
      "rec-2-0",
    ]);
    expect(out.pagesFetched).toBe(3);
    expect(out.truncated).toBe(false);
  });

  it("starts at a given 1-based page (audit logs)", async () => {
    const fetchPage = pager({ 2: auditPage(2, 3, 3), 3: auditPage(3, 3, 1) });
    const out = await collectPages({
      fetchPage,
      startPage: 2,
      firstPage: 1,
      maxItems: 100,
      extract: extractAuditLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([2, 3]);
    expect(out.items).toHaveLength(4);
    expect(out.pagesFetched).toBe(2);
    expect(out.truncated).toBe(false);
  });

  it("walks 1-based activity-log pages until pagesCount", async () => {
    const fetchPage = pager({ 1: activityPage(1, 2, 2), 2: activityPage(2, 2, 2) });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      extract: extractActivityLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(out.items.map((r) => r["id"])).toEqual(["act-1-0", "act-1-1", "act-2-0", "act-2-1"]);
    expect(out.pagesFetched).toBe(2);
    expect(out.truncated).toBe(false);
  });

  it("starts at a given 1-based page", async () => {
    const fetchPage = pager({ 3: activityPage(3, 4, 1), 4: activityPage(4, 4, 1) });
    const out = await collectPages({
      fetchPage,
      startPage: 3,
      firstPage: 1,
      maxItems: 100,
      extract: extractActivityLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([3, 4]);
    expect(out.pagesFetched).toBe(2);
  });

  it("a start page beyond pagesCount fetches once and stops", async () => {
    const fetchPage = pager({ 9: recordingsPage(9, 3, 0) });
    const out = await collectPages({
      fetchPage,
      startPage: 9,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ items: [], pagesFetched: 1, truncated: false });
  });
});

describe("collectPages stop signals", () => {
  it("stops on nextPage null even when pagesCount says more", async () => {
    const fetchPage = pager({ 0: recordingsPage(0, 5, 2, null) });
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(out.truncated).toBe(false);
  });

  it("stops on an empty-string nextPage", async () => {
    const fetchPage = pager({ 1: activityPage(1, 5, 2, "") });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      extract: extractActivityLogs,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(out.pagesFetched).toBe(1);
  });

  it("stops on a missing nextPage", async () => {
    const page = auditPage(1, 5, 2);
    delete (page as { nextPage?: unknown }).nextPage;
    const fetchPage = pager({ 1: page });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      extract: extractAuditLogs,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(out.items).toHaveLength(2);
  });

  it("stops on an empty items array even when nextPage and pagesCount say more", async () => {
    const fetchPage = pager({ 1: auditPage(1, 5, 1), 2: auditPage(2, 5, 0, NEXT_URL) });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      extract: extractAuditLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(out.items).toHaveLength(1);
    expect(out.pagesFetched).toBe(2);
    expect(out.truncated).toBe(false);
  });

  describe("a page emptied by a filter (markRowsFiltered) is not the last page", () => {
    /** Page `page` as the server sent it, with every row then removed by a filter. */
    const emptied = (page: number, pagesCount: number, nextPage?: string | null) =>
      markRowsFiltered({ ...recordingsPage(page, pagesCount, 2, nextPage), recordings: [] });

    it("keeps walking past it and returns the later rows", async () => {
      const fetchPage = pager({
        0: recordingsPage(0, 4, 1),
        1: emptied(1, 4),
        2: emptied(2, 4),
        3: recordingsPage(3, 4, 2),
      });
      const out = await collectPages({
        fetchPage,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      });
      expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([0, 1, 2, 3]);
      expect(out.items.map((r) => r.id)).toEqual(["rec-0-0", "rec-3-0", "rec-3-1"]);
      expect(out.truncated).toBe(false);
    });

    it("still stops on pagesCount and on a missing nextPage", async () => {
      const byCount = pager({ 0: emptied(0, 2, NEXT_URL), 1: emptied(1, 2, NEXT_URL) });
      const counted = await collectPages({
        fetchPage: byCount,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      });
      expect(byCount.mock.calls.map((c) => c[0])).toEqual([0, 1]);
      expect(counted).toEqual({ items: [], pagesFetched: 2, truncated: false });

      const byNext = pager({ 0: emptied(0, 5, null) });
      await collectPages({
        fetchPage: byNext,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      });
      expect(byNext).toHaveBeenCalledTimes(1);
    });

    it(`still stops after the hard cap of ${MAX_PAGES} pages`, async () => {
      const fetchPage = vi.fn(async (page: number) => emptied(page, 1_000_000, NEXT_URL));
      const out = await collectPages({
        fetchPage,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      });
      expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES);
      expect(out).toEqual({ items: [], pagesFetched: MAX_PAGES, truncated: true });
    });

    it("the mark is invisible in JSON and in a spread copy", () => {
      const page = emptied(0, 2);
      expect(JSON.stringify(page)).toBe(JSON.stringify({ ...page }));
      expect(Object.keys(page)).toEqual(Object.keys({ ...page }));
      expect(extractRecordings(page).rowsFiltered).toBe(true);
      expect(extractRecordings({ ...page }).rowsFiltered).toBeUndefined();
      expect(extractRecordings(recordingsPage(0, 2, 0)).rowsFiltered).toBeUndefined();
      expect(extractRecordings(undefined).rowsFiltered).toBeUndefined();
    });
  });

  it("stops at maxItems mid-page and reports truncated", async () => {
    const fetchPage = pager({ 0: recordingsPage(0, 3, 4), 1: recordingsPage(1, 3, 4) });
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 6,
      extract: extractRecordings,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([0, 1]);
    expect(out.items.map((r) => r.id)).toEqual([
      "rec-0-0",
      "rec-0-1",
      "rec-0-2",
      "rec-0-3",
      "rec-1-0",
      "rec-1-1",
    ]);
    expect(out.pagesFetched).toBe(2);
    expect(out.truncated).toBe(true);
  });

  it("maxItems reached exactly at a page boundary with more pages is truncated, without an extra fetch", async () => {
    const fetchPage = pager({ 1: activityPage(1, 3, 2), 2: activityPage(2, 3, 2) });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 4,
      extract: extractActivityLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(out.items).toHaveLength(4);
    expect(out.truncated).toBe(true);
  });

  it("maxItems reached exactly on the last page is not truncated", async () => {
    const fetchPage = pager({ 0: recordingsPage(0, 2, 2), 1: recordingsPage(1, 2, 2) });
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 4,
      extract: extractRecordings,
    });
    expect(out.items).toHaveLength(4);
    expect(out.truncated).toBe(false);
  });

  it("uses the response page number for the pagesCount check when present", async () => {
    // Server reports page 2 of 3 (0-based) for the requested page 0: that is the last page.
    const fetchPage = pager({ 0: recordingsPage(2, 3, 1, NEXT_URL) });
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 100,
      extract: extractRecordings,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(out.pagesFetched).toBe(1);
  });

  it("keeps walking on nextPage alone when pagesCount is missing", async () => {
    const p0 = activityPage(1, 2, 1);
    const p1 = activityPage(2, 2, 1);
    delete (p0 as { pagesCount?: unknown }).pagesCount;
    delete (p1 as { pagesCount?: unknown }).pagesCount;
    p1.nextPage = null;
    const fetchPage = pager({ 1: p0, 2: p1 });
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      extract: extractActivityLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(out.items).toHaveLength(2);
  });
});

describe("collectPages safety", () => {
  it("never fetches a URL taken from the response: fetchPage only receives page numbers", async () => {
    const fetchPage = pager({
      0: recordingsPage(0, 3, 1, NEXT_URL),
      1: recordingsPage(1, 3, 1, NEXT_URL),
      2: recordingsPage(2, 3, 1, NEXT_URL),
    });
    const globalFetch = vi.spyOn(globalThis, "fetch");
    try {
      await collectPages({
        fetchPage,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      });
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
    for (const [arg] of fetchPage.mock.calls) expect(typeof arg).toBe("number");
    expect(fetchPage.mock.calls.flat()).not.toContain(NEXT_URL);
  });

  it(`stops after the hard cap of ${MAX_PAGES} pages on a server that never ends`, async () => {
    const fetchPage = vi.fn(async (page: number) => recordingsPage(page, 1_000_000, 1, NEXT_URL));
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 1_000_000,
      extract: extractRecordings,
    });
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES);
    expect(out.pagesFetched).toBe(MAX_PAGES);
    expect(out.items).toHaveLength(MAX_PAGES);
    expect(out.truncated).toBe(true);
  });

  it("honours a smaller maxPages override", async () => {
    const fetchPage = vi.fn(async (page: number) => activityPage(page, 50, 1));
    const out = await collectPages({
      fetchPage,
      startPage: 1,
      firstPage: 1,
      maxItems: 100,
      maxPages: 3,
      extract: extractActivityLogs,
    });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
    expect(out.truncated).toBe(true);
  });

  it("stops even when the server keeps returning the same page number", async () => {
    const fetchPage = vi.fn(async (_page: number) => recordingsPage(0, 5, 1, NEXT_URL));
    const out = await collectPages({
      fetchPage,
      startPage: 0,
      firstPage: 0,
      maxItems: 1000,
      extract: extractRecordings,
    });
    // Walking uses the requested page counter, so a stuck server still terminates (pagesCount 5).
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([0, 1, 2, 3, 4]);
    expect(out.pagesFetched).toBe(5);
  });

  it("propagates a fetchPage error", async () => {
    const fetchPage = vi.fn(async (page: number) => {
      if (page === 1) throw new Error("boom");
      return recordingsPage(page, 3, 1);
    });
    await expect(
      collectPages({
        fetchPage,
        startPage: 0,
        firstPage: 0,
        maxItems: 100,
        extract: extractRecordings,
      }),
    ).rejects.toThrow("boom");
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects maxItems %s before fetching", async (maxItems) => {
    const fetchPage = vi.fn(async () => recordingsPage(0, 1, 1));
    await expect(
      collectPages({ fetchPage, startPage: 0, firstPage: 0, maxItems, extract: extractRecordings }),
    ).rejects.toThrow(RangeError);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [-1, 0],
    [0.5, 0],
  ])("rejects startPage %s for firstPage %s before fetching", async (startPage, firstPage) => {
    const fetchPage = vi.fn(async () => activityPage(1, 1, 1));
    await expect(
      collectPages({
        fetchPage,
        startPage,
        firstPage: firstPage as 0 | 1,
        maxItems: 10,
        extract: extractActivityLogs,
      }),
    ).rejects.toThrow(RangeError);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("rejects maxPages below 1", async () => {
    const fetchPage = vi.fn(async () => recordingsPage(0, 1, 1));
    await expect(
      collectPages({
        fetchPage,
        startPage: 0,
        firstPage: 0,
        maxItems: 10,
        maxPages: 0,
        extract: extractRecordings,
      }),
    ).rejects.toThrow(RangeError);
  });
});

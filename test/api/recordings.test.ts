import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { createHttp } from "../../src/api/http.js";
import { createRecordingsApi, type RecordingFilters } from "../../src/api/recordings.js";

const BASE = "https://api.example.com/api/integration/v1";
const UPN = "first.last+tag@example.com";
const UPN_ENCODED = "first.last%2Btag%40example.com";

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
}

function setup(body: string, contentType = "application/json", status = 200) {
  const fetch = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(body, { status, headers: { "content-type": contentType } }),
  );
  const http = createHttp({
    config: { host: "api.example.com", timeoutMs: 5000 },
    tokens: { getToken: async () => "tok-1", invalidate: () => {} },
    fetch: fetch as unknown as typeof globalThis.fetch,
  });
  const api = createRecordingsApi(http);
  const call = (index = 0) => {
    const [url, init] = fetch.mock.calls[index]!;
    return { url: String(url), accept: new Headers(init!.headers).get("accept") };
  };
  return { api, fetch, call };
}

const ALL_FILTERS: RecordingFilters = {
  from: "2026-06-01T00:00:00Z",
  to: "2026-06-30T23:59:59+02:00",
  ownersUpns: ["a@example.com", "b@example.com"],
  participants: ["c@example.com"],
  sharedExternalOnly: true,
  sharedWithOrgOnly: false,
  includeFailed: true,
  meetingStatus: "ready",
  systemMeetingId: "sys-1",
  withContent: true,
  limit: 25,
  page: 2,
  sortBy: "subject",
  sortDirection: 1,
};

const ALL_FILTERS_QUERY =
  "from=2026-06-01T00%3A00%3A00Z&to=2026-06-30T23%3A59%3A59%2B02%3A00" +
  "&ownersUpns=a%40example.com&ownersUpns=b%40example.com&participants=c%40example.com" +
  "&sharedExternalOnly=true&sharedWithOrgOnly=false&includeFailed=true&meetingStatus=ready" +
  "&systemMeetingId=sys-1&withContent=true&limit=25&page=2&sortBy=subject&sortDirection=1";

describe("recording list methods", () => {
  const cases = [
    {
      name: "listRecordings",
      path: "/recordings",
      run: (api: Api, f?: RecordingFilters) => api.listRecordings(f),
    },
    {
      name: "listUserRecordings",
      path: `/recordings/user/${UPN_ENCODED}`,
      run: (api: Api, f?: RecordingFilters) => api.listUserRecordings(UPN, f),
    },
    {
      name: "listRecordingsWithInsights",
      path: "/recordings/insights",
      run: (api: Api, f?: RecordingFilters) => api.listRecordingsWithInsights(f),
    },
    {
      name: "listUserRecordingsWithInsights",
      path: `/recordings/insights/user/${UPN_ENCODED}`,
      run: (api: Api, f?: RecordingFilters) => api.listUserRecordingsWithInsights(UPN, f),
    },
  ];

  for (const { name, path, run } of cases) {
    describe(name, () => {
      it("calls the exact path with no query when no filters are given", async () => {
        const { api, call } = setup(fixture("recordings-list.json"));
        await run(api);
        expect(call().url).toBe(`${BASE}${path}`);
        expect(call().accept).toBe("application/json");
      });

      it("maps every filter to its spec query parameter", async () => {
        const { api, call } = setup(fixture("recordings-list.json"));
        await run(api, ALL_FILTERS);
        expect(call().url).toBe(`${BASE}${path}?${ALL_FILTERS_QUERY}`);
      });

      it("skips undefined filters", async () => {
        const { api, call } = setup(fixture("recordings-list.json"));
        await run(api, { limit: 1, page: undefined, ownersUpns: undefined });
        expect(call().url).toBe(`${BASE}${path}?limit=1`);
      });

      it("returns the parsed page with pageRecord and recordings", async () => {
        const { api } = setup(fixture("recordings-list.json"));
        const page = await run(api);
        expect(page.pageRecord?.pagesCount).toBe(38);
        expect(page.pageRecord?.page).toBe(0);
        expect(page.recordings?.[0]?.id).toBe("6a326751f941c53dcb066327");
        expect(page.recordings?.[0]?.subject).toBe("Weekly Sync");
        expect(page.recordings?.[0]?.startTime).toBe("2026-06-11T09:00:12Z");
        // Fields that are not typed pass through untouched.
        expect(page.recordings?.[0]?.["content"]).toEqual(
          JSON.parse(fixture("recordings-list.json")).recordings[0].content,
        );
      });
    });
  }

  it("does not mutate the filter object", async () => {
    const { api } = setup(fixture("recordings-list.json"));
    const filters: RecordingFilters = { ownersUpns: ["a@example.com"], limit: 5 };
    const copy = structuredClone(filters);
    await api.listRecordings(filters);
    expect(filters).toEqual(copy);
  });

  it("rejects an empty or dot-segment upn before any request", async () => {
    const { api, fetch } = setup(fixture("recordings-list.json"));
    await expect(api.listUserRecordings("")).rejects.toThrow(/invalid path parameter/);
    await expect(api.listUserRecordingsWithInsights("..")).rejects.toThrow(
      /invalid path parameter/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("encodes a upn containing a slash as a single segment", async () => {
    const { api, call } = setup(fixture("recordings-list.json"));
    await api.listUserRecordings("a/../b@example.com");
    expect(call().url).toBe(`${BASE}/recordings/user/a%2F..%2Fb%40example.com`);
  });
});

describe("recording detail methods", () => {
  const ID = "6a326751f941c53dcb066327";

  it("getRecording calls /recordings/{id}", async () => {
    const { api, call } = setup(fixture("recording.json"));
    const recording = await api.getRecording(ID);
    expect(call().url).toBe(`${BASE}/recordings/${ID}`);
    expect(recording.id).toBe(ID);
    expect(recording.subject).toBe("Weekly Sync");
  });

  it("getRecordingWithInsights calls /recordings/{id}/insights", async () => {
    const { api, call } = setup(fixture("recording-insights.json"));
    const recording = await api.getRecordingWithInsights(ID);
    expect(call().url).toBe(`${BASE}/recordings/${ID}/insights`);
    expect(recording.id).toBe(ID);
    expect(recording["systemTemplates"]).toEqual([
      expect.objectContaining({ id: "tpl_out_1", templateId: "tpl_lib_1" }),
    ]);
  });

  it("getInsightContent calls /recordings/{id}/insights/{insightId}", async () => {
    const { api, call } = setup(fixture("insight-content.json"));
    const content = await api.getInsightContent(ID, "sum_5c1a2b3d");
    expect(call().url).toBe(`${BASE}/recordings/${ID}/insights/sum_5c1a2b3d`);
    expect(content.contentType).toBe("text/plain");
    expect(content.content).toMatch(/^The mobile gallery/);
  });

  it("getTemplateContent calls /recordings/{id}/templates/{templateId}", async () => {
    const { api, call } = setup(fixture("template-content.json"));
    const content = await api.getTemplateContent(ID, "tpl_out_1");
    expect(call().url).toBe(`${BASE}/recordings/${ID}/templates/tpl_out_1`);
    expect(content).toEqual({
      content: '<div dir="ltr"><h1>...</h1>...</div>',
      contentType: "text/html",
    });
  });

  it("getTranscript requests text/vtt and returns the raw string", async () => {
    const vtt = fixture("transcript.vtt");
    const { api, call } = setup(vtt, "text/vtt");
    const transcript = await api.getTranscript(ID);
    expect(call().url).toBe(`${BASE}/recordings/${ID}/transcript`);
    expect(call().accept).toBe("text/vtt");
    expect(transcript).toBe(vtt);
    expect(transcript.startsWith("WEBVTT")).toBe(true);
  });

  it("probeTranscript requests text/vtt and returns only the status", async () => {
    const { api, call } = setup(fixture("transcript.vtt"), "text/vtt");
    await expect(api.probeTranscript(ID)).resolves.toBe(200);
    expect(call().url).toBe(`${BASE}/recordings/${ID}/transcript`);
    expect(call().accept).toBe("text/vtt");
  });

  it("percent-encodes id, insightId and templateId", async () => {
    const { api, call } = setup(fixture("insight-content.json"));
    await api.getInsightContent("id/1?x", "ins#2");
    await api.getTemplateContent("id 1", "tpl&2");
    expect(call(0).url).toBe(`${BASE}/recordings/id%2F1%3Fx/insights/ins%232`);
    expect(call(1).url).toBe(`${BASE}/recordings/id%201/templates/tpl%262`);
  });

  it("rejects empty or dot-segment ids before any request", async () => {
    const { api, fetch } = setup(fixture("recording.json"));
    await expect(api.getRecording("")).rejects.toThrow(/invalid path parameter/);
    await expect(api.getRecordingWithInsights(".")).rejects.toThrow(/invalid path parameter/);
    await expect(api.getInsightContent("id", "")).rejects.toThrow(/invalid path parameter/);
    await expect(api.getTemplateContent("..", "t")).rejects.toThrow(/invalid path parameter/);
    await expect(api.getTranscript("")).rejects.toThrow(/invalid path parameter/);
    await expect(api.probeTranscript("..")).rejects.toThrow(/invalid path parameter/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("propagates API errors as MeetingInsightsError", async () => {
    const body = JSON.stringify({
      error: { code: "RESOURCE_NOT_FOUND", description: "Recording not found", request_id: "r1" },
    });
    const { api } = setup(body, "application/json", 404);
    const error = await api.getRecording("missing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeetingInsightsError);
    expect((error as MeetingInsightsError).code).toBe("RESOURCE_NOT_FOUND");
    expect((error as MeetingInsightsError).status).toBe(404);
  });
});

type Api = ReturnType<typeof createRecordingsApi>;

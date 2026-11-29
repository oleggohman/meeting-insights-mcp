import { afterEach, describe, expect, it, vi } from "vitest";
import { runSmoke } from "../scripts/smoke.js";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const TOKEN = "eyJFAKE-SMOKE-ACCESS-TOKEN";
const CLIENT_ID = "fake-client-id-value";
const CLIENT_SECRET = "fake-client-secret-value";
const GATEWAY_SECRET = "fake-gateway-secret-0123456789abcdef-placeholder";
const RECORDING_ID = "rec_fake_0123456789";
const SUBJECT = "Top Secret Board Meeting";
const UPN = "someone.private@example.com";
const DISPLAY_NAME = "Private Person";
const TRANSCRIPT_TEXT = "Confidential spoken words";
const INSIGHT_TEXT = "Hidden insight paragraph";

const FAKE_ENV = {
  MI_LIVE: "1",
  MeetingInsights_CLIENT_ID: CLIENT_ID,
  MeetingInsights_CLIENT_SECRET: CLIENT_SECRET,
  MeetingInsights_HOST: "api.example.com",
  MeetingInsights_IAM_HOST: "iam.example.com",
};

const SENSITIVE = [
  TOKEN,
  CLIENT_ID,
  CLIENT_SECRET,
  RECORDING_ID,
  SUBJECT,
  UPN,
  DISPLAY_NAME,
  TRANSCRIPT_TEXT,
  INSIGHT_TEXT,
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recording(vttStatus: string) {
  return {
    id: RECORDING_ID,
    subject: SUBJECT,
    startTime: "2026-06-11T09:00:12Z",
    meetingOwner: { userId: "u1", displayName: DISPLAY_NAME, email: UPN },
    content: { transcriptionInfo: [{ vttFiles: { status: vttStatus } }] },
  };
}

interface Options {
  recordings?: unknown[];
  vttStatus?: string;
  failAudit?: boolean;
}

/** Routed fake API; records every requested URL. */
function fakeFetch(options: Options = {}) {
  const { vttStatus = "Ready", failAudit = false } = options;
  const recordings = options.recordings ?? [recording(vttStatus)];
  const urls: URL[] = [];
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.host === "iam.example.com") return json({ access_token: TOKEN, expires_in: 900 });
    const path = url.pathname.replace("/api/integration/v1", "");
    const page = { page: 0, pageSize: 1, nextPage: null, pagesCount: 1, totalCount: 1 };
    if (path === "/recordings" || path === "/recordings/insights") {
      return json({ pageRecord: page, recordings });
    }
    if (path === `/recordings/${RECORDING_ID}`) return json(recording(vttStatus));
    if (path === `/recordings/${RECORDING_ID}/insights`) {
      return json({ ...recording(vttStatus), insights: [{ text: INSIGHT_TEXT }] });
    }
    if (path === `/recordings/${RECORDING_ID}/transcript`) {
      return new Response(
        `WEBVTT\n\n00:00.000 --> 00:01.000\n<v ${DISPLAY_NAME}>${TRANSCRIPT_TEXT}\n`,
        {
          status: 200,
          headers: { "content-type": "text/vtt" },
        },
      );
    }
    if (path === "/auditLogs") {
      if (failAudit) {
        return json(
          { error: { code: "INSUFFICIENT_PERMISSIONS", description: "no", request_id: "rq" } },
          403,
        );
      }
      return json({
        data: [{ user: { upn: UPN, displayName: DISPLAY_NAME }, activity: "Login" }],
        page: 1,
        pageSize: 1,
      });
    }
    if (path === "/systemActivityLogs" || path === "/apiActivityLogs") {
      return json({ data: [{ id: "x", description: SUBJECT }], page: 1, pageSize: 1 });
    }
    return json({ error: { code: "RESOURCE_NOT_FOUND", description: "nope" } }, 404);
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, spy: fetch, urls };
}

async function run(env: Record<string, string | undefined>, fetch?: typeof globalThis.fetch) {
  const out: string[] = [];
  const code = await runSmoke({ env, fetch, log: (line) => void out.push(line), now: () => NOW });
  return { code, out, all: out.join("\n") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("smoke gate (MI_LIVE unset)", () => {
  it("makes no network call, prints a notice and exits 0", async () => {
    const global = vi.spyOn(globalThis, "fetch");
    const { fetch, spy } = fakeFetch();
    for (const env of [{}, { MI_LIVE: "" }, { MI_LIVE: "0" }, { ...FAKE_ENV, MI_LIVE: "yes" }]) {
      const { code, out } = await run(env, fetch);
      expect(code).toBe(0);
      expect(out.join("\n")).toMatch(/MI_LIVE=1/);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });
});

describe("smoke run (MI_LIVE=1, mocked fetch)", () => {
  it("prints one status line per step and exits 0 when all pass", async () => {
    const { fetch } = fakeFetch();
    const { code, out } = await run(FAKE_ENV, fetch);
    const steps = out.filter((l) => l.startsWith("STEP "));
    expect(steps).toEqual([
      "STEP token: OK",
      "STEP check_connection: OK",
      "STEP list_recordings: OK",
      "STEP get_recording: OK",
      "STEP get_recording_insights: OK",
      "STEP get_transcript: OK",
      "STEP get_audit_logs: OK",
      "STEP get_system_activity_logs: OK",
      "STEP get_api_activity_logs: OK",
      "STEP get_api_activity_logs_default_from: OK",
      "STEP resources_list: OK",
      "STEP prompts_list: OK",
    ]);
    expect(code).toBe(0);
    expect(out).toContain("SHAPE list_recordings: keys=[pageRecord,recordings] recordings=1");
    expect(out).toContain("SHAPE get_audit_logs: keys=[data,page,pageSize] data=1");
    expect(out.some((l) => /^SHAPE get_transcript: chars=\d+ lines=\d+$/.test(l))).toBe(true);
    expect(out.some((l) => /^SHAPE prompts_list: prompts=4$/.test(l))).toBe(true);
    expect(out.some((l) => /^SHAPE resources_list: resources=\d+ templates=5$/.test(l))).toBe(true);
  });

  it("never prints tokens, secrets, ids, UPNs, names, subjects or meeting text", async () => {
    const { fetch } = fakeFetch();
    const { all } = await run({ ...FAKE_ENV, MeetingInsights_LOG_LEVEL: "debug" }, fetch);
    for (const value of SENSITIVE) expect(all).not.toContain(value);
  });

  it("uses 1-day windows with page size 1, and omits from for the default-from step", async () => {
    const { fetch, urls } = fakeFetch();
    await run(FAKE_ENV, fetch);
    const dayAgo = new Date(NOW - 86_400_000).toISOString();
    // check_connection probes first; the smoke steps' own calls come last.
    const audit = urls.filter((u) => u.pathname.endsWith("/auditLogs")).at(-1)!;
    expect(audit.searchParams.get("from")).toBe(dayAgo);
    expect(audit.searchParams.get("pageSize")).toBe("1");
    expect(audit.searchParams.has("limit")).toBe(false);
    const system = urls.filter((u) => u.pathname.endsWith("/systemActivityLogs")).at(-1)!;
    expect(system.searchParams.get("from")).toBe(dayAgo);
    expect(system.searchParams.get("pageSize")).toBe("1");
    const api = urls.filter((u) => u.pathname.endsWith("/apiActivityLogs"));
    expect(api).toHaveLength(2);
    expect(api[0]!.searchParams.get("from")).toBe(dayAgo);
    // The tool fills in now - 7 days when from is omitted.
    expect(api[1]!.searchParams.get("from")).toBe(new Date(NOW - 7 * 86_400_000).toISOString());
    const list = urls
      .filter(
        (u) => u.pathname.endsWith("/recordings") && u.searchParams.get("withContent") === "true",
      )
      .at(-1)!;
    expect(list.searchParams.get("limit")).toBe("1");
  });

  it("skips the transcript when the vtt is not Ready", async () => {
    const { fetch, urls } = fakeFetch({ vttStatus: "Processing" });
    const { code, out } = await run(FAKE_ENV, fetch);
    expect(code).toBe(0);
    expect(out.find((l) => l.startsWith("STEP get_transcript:"))).toMatch(
      /^STEP get_transcript: SKIPPED \(/,
    );
    expect(urls.some((u) => u.pathname.endsWith("/transcript"))).toBe(false);
  });

  it("skips every per-recording step when there is no recording", async () => {
    const { fetch } = fakeFetch({ recordings: [] });
    const { code, out } = await run(FAKE_ENV, fetch);
    expect(code).toBe(0);
    for (const name of ["get_recording", "get_recording_insights", "get_transcript"]) {
      expect(out.find((l) => l.startsWith(`STEP ${name}:`))).toMatch(/SKIPPED \(no recording\)/);
    }
  });

  it("reports a failing step with its error code and exits non-zero", async () => {
    const { fetch } = fakeFetch({ failAudit: true });
    const { code, out, all } = await run(FAKE_ENV, fetch);
    expect(code).not.toBe(0);
    expect(out).toContain("STEP get_audit_logs: ERROR INSUFFICIENT_PERMISSIONS (HTTP 403)");
    expect(out).toContain("STEP get_system_activity_logs: OK");
    for (const value of SENSITIVE) expect(all).not.toContain(value);
  });

  it("exits non-zero with a config error when variables are missing", async () => {
    const { fetch, spy } = fakeFetch();
    const { code, out } = await run({ MI_LIVE: "1" }, fetch);
    expect(code).not.toBe(0);
    expect(out.join("\n")).toMatch(/STEP config: ERROR CONFIG/);
    expect(out.join("\n")).toMatch(/MeetingInsights_CLIENT_ID/);
    expect(out.join("\n")).not.toMatch(/MeetingInsights_HOST/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("stops before any network call when the environment holds a gateway config", async () => {
    const global = vi.spyOn(globalThis, "fetch");
    const { fetch, spy } = fakeFetch();
    const env = {
      ...FAKE_ENV,
      MeetingInsights_MODE: "gateway",
      MeetingInsights_GATEWAY_SECRET: GATEWAY_SECRET,
      MeetingInsights_AUTH_JWKS_URL: "https://litellm.example.com/.well-known/jwks.json",
      MeetingInsights_AUTH_ISSUER: "https://litellm.example.com",
      MeetingInsights_AUTH_AUDIENCE: "meeting-insights",
    };
    const { code, out, all } = await run(env, fetch);
    expect(code).toBe(1);
    expect(out).toEqual([
      "STEP config: ERROR smoke runs in local mode; unset MeetingInsights_MODE",
    ]);
    expect(all).not.toContain(GATEWAY_SECRET);
    expect(spy).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });

  it("reports a token failure without printing the secret", async () => {
    const fetch = vi.fn(async () =>
      json({ error: { code: "INVALID_CLIENT", description: `bad ${CLIENT_SECRET}` } }, 401),
    ) as unknown as typeof globalThis.fetch;
    const { code, out, all } = await run(FAKE_ENV, fetch);
    expect(code).not.toBe(0);
    expect(out.find((l) => l.startsWith("STEP token:"))).toMatch(/^STEP token: ERROR /);
    expect(all).not.toContain(CLIENT_SECRET);
  });
});

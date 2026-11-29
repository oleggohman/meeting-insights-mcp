import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MeetingInsightsError } from "../../src/api/errors.js";
import { loadConfig, type Config } from "../../src/config.js";
import type { MeetingInsightsApi, ServerDeps } from "../../src/server.js";
import { connect, memoryLogger, resultText } from "../helpers.js";

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

const RECORDING = JSON.parse(fixture("recording.json")) as unknown;
const RECORDING_INSIGHTS = JSON.parse(fixture("recording-insights.json")) as unknown;
const INSIGHT_CONTENT = JSON.parse(fixture("insight-content.json")) as unknown;
const TEMPLATE_CONTENT = JSON.parse(fixture("template-content.json")) as unknown;
const TRANSCRIPT_VTT = fixture("transcript.vtt");

const METADATA = "extapi/metadata/r";
const INSIGHTS = "extapi/insights/r";
const VTT = "extapi/vtt/r";

function validConfig(): Config {
  const result = loadConfig({
    MeetingInsights_CLIENT_ID: "client-id",
    MeetingInsights_CLIENT_SECRET: "client-secret",
    MeetingInsights_HOST: "api.example.com",
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

function fakeApi() {
  return {
    getRecording: vi.fn(async (..._args: unknown[]) => RECORDING),
    getRecordingWithInsights: vi.fn(async (..._args: unknown[]) => RECORDING_INSIGHTS),
    getInsightContent: vi.fn(async (..._args: unknown[]) => INSIGHT_CONTENT),
    getTemplateContent: vi.fn(async (..._args: unknown[]) => TEMPLATE_CONTENT),
    getTranscript: vi.fn(async (..._args: unknown[]) => TRANSCRIPT_VTT),
  };
}
type FakeApi = ReturnType<typeof fakeApi>;

function deps(api: FakeApi): ServerDeps {
  return {
    config: { ok: true, config: validConfig() },
    api: api as unknown as MeetingInsightsApi,
    tokens: { getToken: async () => "token", status: () => ({ hasToken: true }) } as never,
    logger: memoryLogger(),
  };
}

async function call(api: FakeApi, name: string, args: Record<string, unknown>) {
  const { client, close } = await connect(deps(api));
  const result = await client.callTool({ name, arguments: args });
  await close();
  return result;
}

const JSON_TOOLS = [
  {
    name: "get_recording",
    method: "getRecording",
    args: { id: "rec-1" },
    expectedCall: ["rec-1"],
    body: RECORDING,
    scopes: [METADATA],
  },
  {
    name: "get_recording_insights",
    method: "getRecordingWithInsights",
    args: { id: "rec-1" },
    expectedCall: ["rec-1"],
    body: RECORDING_INSIGHTS,
    scopes: [METADATA, INSIGHTS],
  },
  {
    name: "get_insight_content",
    method: "getInsightContent",
    args: { id: "rec-1", insightId: "sum_5c1a2b3d" },
    expectedCall: ["rec-1", "sum_5c1a2b3d"],
    body: INSIGHT_CONTENT,
    scopes: [INSIGHTS],
  },
  {
    name: "get_template_content",
    method: "getTemplateContent",
    args: { id: "rec-1", templateId: "tpl-1" },
    expectedCall: ["rec-1", "tpl-1"],
    body: TEMPLATE_CONTENT,
    scopes: [INSIGHTS],
  },
] as const;

const ALL_TOOLS = [
  ...JSON_TOOLS,
  {
    name: "get_transcript",
    method: "getTranscript",
    args: { id: "rec-1" },
    expectedCall: ["rec-1"],
    body: TRANSCRIPT_VTT,
    scopes: [VTT],
  },
] as const;

const ALL_SCOPES = [METADATA, INSIGHTS, VTT];

async function listedTools() {
  const { client, close } = await connect(deps(fakeApi()));
  const { tools } = await client.listTools();
  await close();
  return tools;
}

describe("recording detail tools: listing", () => {
  it("lists the five tools with read-only annotations and exactly their scopes", async () => {
    const tools = await listedTools();
    for (const spec of ALL_TOOLS) {
      const tool = tools.find((t) => t.name === spec.name);
      expect(tool, spec.name).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      const description = tool!.description!;
      for (const scope of ALL_SCOPES) {
        if ((spec.scopes as readonly string[]).includes(scope)) {
          expect(description, `${spec.name} ${scope}`).toContain(scope);
        } else {
          expect(description, `${spec.name} ${scope}`).not.toContain(scope);
        }
      }
      expect(tool!.inputSchema.required).toEqual(expect.arrayContaining(Object.keys(spec.args)));
    }
  });

  it("descriptions carry the spec rules", async () => {
    const tools = await listedTools();
    const desc = (name: string) => tools.find((t) => t.name === name)!.description!;

    expect(desc("get_template_content")).toContain("systemTemplates[].id");
    expect(desc("get_template_content")).toMatch(/not its `?templateId`? field/);
    expect(desc("get_recording_insights")).toContain("systemTemplates[].id");
    expect(desc("get_insight_content")).toContain("systemSummaries[].id");
    for (const name of ["get_recording_insights", "get_insight_content"]) {
      expect(desc(name), name).toContain("recapStatus");
      expect(desc(name), name).toMatch(/inline/);
      // Pending statuses are retried later, terminal ones are not.
      for (const status of ["Init", "WaitingForTranscription", "WaitingForAI"]) {
        expect(desc(name), `${name} ${status}`).toContain(status);
      }
      for (const status of [
        "Failed",
        "Empty",
        "TranscriptionTooShort",
        "AiLimitReached",
        "LanguageNotDetected",
      ]) {
        expect(desc(name), `${name} ${status}`).toContain(status);
      }
      expect(desc(name), name).toMatch(/without a recapStatus .*usable as-is/);
    }
    expect(desc("get_recording_insights")).toContain("systemActionItems");
    expect(desc("get_recording_insights")).toContain("systemDecisions");
    // The content tools are a fallback for usable entries only (a final status has null text).
    for (const name of ["get_recording_insights", "get_insight_content"]) {
      expect(desc(name), name).toMatch(/usable entry's inline text is missing or null/);
    }
    // Shapes without a plain `content`: nested meeting prep entries and outline topics.
    expect(desc("get_recording_insights")).toContain("systemMeetingPrep[].systemMeetingPrep[]");
    expect(desc("get_recording_insights")).toContain("systemOutlines[].topics[]");
    expect(desc("get_recording_insights")).not.toContain("on the other entries");
    // Only a pending meeting has empty arrays that are not final.
    expect(desc("get_recording_insights")).toMatch(
      /empty systemActionItems or systemDecisions array means "not generated yet", not "none"/,
    );
    expect(desc("get_recording_insights")).toMatch(
      /While any entry is pending \(recapStatus Init, WaitingForTranscription or WaitingForAI\) or the transcript is still being produced \(vttFiles\.status neither "Ready" nor "Failed"\)/,
    );
    expect(desc("get_recording_insights")).not.toMatch(
      /still processing or the transcript is not Ready/,
    );
    expect(desc("get_recording_insights")).toMatch(
      /final status \(Failed, Empty, TranscriptionTooShort, AiLimitReached, LanguageNotDetected\) or the transcript Failed, empty arrays mean none were produced: report that with the reason, do not retry/,
    );
    // Templates carry no recapStatus: the rule would cancel the tool.
    expect(desc("get_template_content")).not.toContain("recapStatus");
    for (const name of ["get_insight_content", "get_template_content"]) {
      expect(desc(name), name).toContain("text/html");
    }
    expect(desc("get_transcript")).toContain(
      'content.transcriptionInfo[].vttFiles.status == "Ready"',
    );
    expect(desc("get_transcript")).toMatch(/format: "vtt"/);
    expect(desc("get_transcript")).toMatch(/per speaker turn/);
    expect(desc("get_transcript")).not.toMatch(/per cue/);
  });

  it("get_transcript exposes format as an optional text|vtt enum", async () => {
    const tools = await listedTools();
    const tool = tools.find((t) => t.name === "get_transcript")!;
    const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.format!.enum).toEqual(["text", "vtt"]);
    expect(tool.inputSchema.required ?? []).not.toContain("format");
  });
});

describe.each(JSON_TOOLS)("$name", (spec) => {
  it("calls the right client method and returns the body as JSON as-is", async () => {
    const api = fakeApi();
    const result = await call(api, spec.name, spec.args);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(resultText(result))).toEqual(spec.body);
    for (const other of ALL_TOOLS) {
      expect(api[other.method]).toHaveBeenCalledTimes(other.method === spec.method ? 1 : 0);
    }
    expect(api[spec.method]).toHaveBeenCalledWith(...spec.expectedCall);
  });

  it("maps a 404 to isError with RESOURCE_NOT_FOUND and request_id, without scopes", async () => {
    const api = fakeApi();
    api[spec.method].mockRejectedValue(
      new MeetingInsightsError({
        code: "RESOURCE_NOT_FOUND",
        status: 404,
        description: "Recording not found",
        requestId: "req-404",
      }),
    );
    const result = await call(api, spec.name, spec.args);
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain("RESOURCE_NOT_FOUND (HTTP 404)");
    expect(text).toContain("request_id: req-404");
    expect(text).not.toContain("Required scopes");
  });

  it("maps a 403 to isError listing the needed scopes", async () => {
    const api = fakeApi();
    api[spec.method].mockRejectedValue(
      new MeetingInsightsError({ code: "INSUFFICIENT_PERMISSIONS", status: 403, description: "x" }),
    );
    const result = await call(api, spec.name, spec.args);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(`Required scopes: ${spec.scopes.join(", ")}`);
  });
});

describe("HTML content", () => {
  it("get_template_content returns text/html content unchanged inside the JSON", async () => {
    const result = await call(fakeApi(), "get_template_content", { id: "r", templateId: "t" });
    const body = JSON.parse(resultText(result)) as { content: string; contentType: string };
    expect(body.contentType).toBe("text/html");
    expect(body.content).toBe((TEMPLATE_CONTENT as { content: string }).content);
  });
});

describe("get_transcript", () => {
  it("returns speaker-labelled text by default", async () => {
    const api = fakeApi();
    const result = await call(api, "get_transcript", { id: "rec-1" });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toBe("[00:00:00] User One: Good morning, everyone.");
    expect(api.getTranscript).toHaveBeenCalledWith("rec-1");
  });

  it('returns text with format: "text"', async () => {
    const result = await call(fakeApi(), "get_transcript", { id: "rec-1", format: "text" });
    expect(resultText(result)).toBe("[00:00:00] User One: Good morning, everyone.");
  });

  it('returns the raw VTT with format: "vtt"', async () => {
    const result = await call(fakeApi(), "get_transcript", { id: "rec-1", format: "vtt" });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toBe(TRANSCRIPT_VTT);
  });

  it("explains an empty conversion instead of returning empty text", async () => {
    const api = fakeApi();
    api.getTranscript.mockResolvedValue("WEBVTT\n\nNOTE no cues here\n");
    const result = await call(api, "get_transcript", { id: "rec-1" });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toMatch(/no cue text/i);
    expect(resultText(result)).toContain('format: "vtt"');
    // The raw document is still returned untouched on request.
    const raw = await call(api, "get_transcript", { id: "rec-1", format: "vtt" });
    expect(resultText(raw)).toBe("WEBVTT\n\nNOTE no cues here\n");
  });

  it("says so when the API returns an empty transcript", async () => {
    const api = fakeApi();
    api.getTranscript.mockResolvedValue("");
    for (const format of ["text", "vtt"]) {
      const result = await call(api, "get_transcript", { id: "rec-1", format });
      expect(resultText(result)).toMatch(/empty transcript/i);
    }
  });

  it("rejects an unknown format without calling the API", async () => {
    const api = fakeApi();
    const result = await call(api, "get_transcript", { id: "rec-1", format: "srt" });
    expect(result.isError).toBe(true);
    expect(api.getTranscript).not.toHaveBeenCalled();
  });

  it("names extapi/vtt/r on a 403", async () => {
    const api = fakeApi();
    api.getTranscript.mockRejectedValue(
      new MeetingInsightsError({
        code: "INSUFFICIENT_PERMISSIONS",
        status: 403,
        description: "Scope missing",
        requestId: "req-403",
      }),
    );
    const result = await call(api, "get_transcript", { id: "rec-1" });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain("INSUFFICIENT_PERMISSIONS (HTTP 403)");
    expect(text).toContain("request_id: req-403");
    expect(text).toContain("Required scopes: extapi/vtt/r");
  });

  it("maps a 404 to RESOURCE_NOT_FOUND", async () => {
    const api = fakeApi();
    api.getTranscript.mockRejectedValue(
      new MeetingInsightsError({ code: "RESOURCE_NOT_FOUND", status: 404, description: "none" }),
    );
    const result = await call(api, "get_transcript", { id: "rec-1" });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("RESOURCE_NOT_FOUND (HTTP 404)");
  });
});

describe("validation", () => {
  it.each(ALL_TOOLS)("$name rejects missing, empty and blank ids", async (spec) => {
    const api = fakeApi();
    const keys = Object.keys(spec.args);
    for (const key of keys) {
      for (const bad of [undefined, "", "   ", 42]) {
        const args: Record<string, unknown> = { ...spec.args };
        if (bad === undefined) delete args[key];
        else args[key] = bad;
        const result = await call(api, spec.name, args);
        expect(result.isError, `${spec.name} ${key}=${String(bad)}`).toBe(true);
      }
    }
    expect(api[spec.method]).not.toHaveBeenCalled();
  });

  it.each(ALL_TOOLS)("$name rejects an unknown argument instead of dropping it", async (spec) => {
    const api = fakeApi();
    const result = await call(api, spec.name, { ...spec.args, limit: 5 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("limit");
    expect(api[spec.method]).not.toHaveBeenCalled();
  });

  it("returns null, not an invalid text block, for an empty 2xx body", async () => {
    const api = fakeApi();
    api.getRecording.mockResolvedValue(undefined as never);
    const result = await call(api, "get_recording", { id: "rec-1" });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toBe("null");
  });

  it("returns compact JSON", async () => {
    const result = await call(fakeApi(), "get_recording", { id: "rec-1" });
    expect(resultText(result)).toBe(JSON.stringify(RECORDING));
  });

  it("trims ids before calling the API", async () => {
    const api = fakeApi();
    await call(api, "get_insight_content", { id: "  rec-1 ", insightId: " sum-1  " });
    expect(api.getInsightContent).toHaveBeenCalledWith("rec-1", "sum-1");
  });
});

describe("missing config", () => {
  it("returns the config error from every detail tool", async () => {
    const { client, close } = await connect({ config: loadConfig({}), logger: memoryLogger() });
    for (const spec of ALL_TOOLS) {
      const result = await client.callTool({ name: spec.name, arguments: spec.args });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/configuration error/i);
    }
    await close();
  });
});

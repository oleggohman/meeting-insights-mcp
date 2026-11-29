// Recording detail tools: one recording's metadata, insights, insight/template content and
// transcript. Content is returned as the API delivers it (HTML included), inside the JSON.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolRunner } from "../server.js";
import { vttToText } from "../transcript.js";
import { SCOPES } from "./connection.js";
import { READ_ONLY_ANNOTATIONS, strictInput, toolResult } from "./result.js";

const idField = (what: string) => z.string().trim().min(1).describe(what);

const ID_SHAPE = { id: idField("Recording id (recordings[].id from a list tool)") };

const RECAP_RULE =
  'An entry is unusable only when it has a recapStatus other than "Ready": Init, ' +
  "WaitingForTranscription and WaitingForAI mean still processing (retry later); Failed, Empty, " +
  "TranscriptionTooShort, AiLimitReached and LanguageNotDetected are final (report the reason, " +
  "do not retry). Entries without a recapStatus (action items, decisions, templates) are usable as-is.";

const PENDING_EMPTY_RULE =
  "While any entry is pending (recapStatus Init, WaitingForTranscription or WaitingForAI) or the " +
  'transcript is still being produced (vttFiles.status neither "Ready" nor "Failed"), an empty ' +
  'systemActionItems or systemDecisions array means "not generated yet", not "none" (retry later). ' +
  "When nothing is pending and processing ended with a final status (Failed, Empty, " +
  "TranscriptionTooShort, AiLimitReached, LanguageNotDetected) or the transcript Failed, empty " +
  "arrays mean none were produced: report that with the reason, do not retry.";

const EMPTY_TRANSCRIPT = "(The API returned an empty transcript for this recording.)";

const NO_CUE_TEXT =
  "(The transcript has no cue text that could be converted to speaker-labelled lines. " +
  'Call get_transcript with format: "vtt" to see the WebVTT as the API delivered it.)';

const CONTENT_RULE =
  "The content is returned as the API delivers it inside the JSON ({content, contentType}); " +
  "when contentType is text/html, content is HTML.";

const TEMPLATE_ID_RULE =
  "templateId must be systemTemplates[].id from get_recording_insights, not its `templateId` field.";

const TRANSCRIPT_RULE =
  'A transcript is available when content.transcriptionInfo[].vttFiles.status == "Ready" ' +
  "(list tools with withContent: true, or get_recording).";

const scopesText = (scopes: readonly string[]) => `Requires scopes: ${scopes.join(" + ")}.`;

/** Plain text block (the transcript is not JSON). */
function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

/** Tool config shared by every detail tool; the description ends with its scopes. */
function config<Shape extends z.ZodRawShape>(
  title: string,
  description: string,
  scopes: readonly string[],
  inputSchema: Shape,
) {
  return {
    title,
    description: `${description} ${scopesText(scopes)}`,
    inputSchema: strictInput(inputSchema),
    annotations: READ_ONLY_ANNOTATIONS,
  };
}

export function registerRecordingDetailTools(server: McpServer, run: ToolRunner): void {
  const metadata = [SCOPES.metadata] as const;
  const withInsights = [SCOPES.metadata, SCOPES.insights] as const;
  const insights = [SCOPES.insights] as const;
  const vtt = [SCOPES.vtt] as const;

  server.registerTool(
    "get_recording",
    config(
      "Get a recording",
      "Gets one recording's metadata (GET /recordings/{id}). " + TRANSCRIPT_RULE,
      metadata,
      ID_SHAPE,
    ),
    ({ id }) => run(async (ctx) => toolResult(await ctx.api.getRecording(id)), metadata),
  );

  server.registerTool(
    "get_recording_insights",
    config(
      "Get a recording with its insights",
      "Gets one recording with its insights (GET /recordings/{id}/insights): systemSummaries, " +
        "systemActionItems, systemDecisions, systemQuestionsAndAnswers, systemTemplates and more. " +
        "The insight text is inline: `contents` on systemSummaries[] and on the nested " +
        "systemMeetingPrep[].systemMeetingPrep[] entries; `content` on systemActionItems[] (with " +
        "assignedUsers, dueDate and dueDateText), systemDecisions[], systemQuestionsAndAnswers[], " +
        "systemIssuesAndSolutions[] and systemTemplates[]; systemOutlines[].topics[] carry title, " +
        "startTime, endTime and subTopics instead of a content field. Use it. Only when a usable " +
        "entry's inline text is missing or null, call get_insight_content with the entry's id (e.g. " +
        "systemSummaries[].id) or get_template_content with systemTemplates[].id (not its " +
        `templateId field). ${RECAP_RULE} ${PENDING_EMPTY_RULE}`,
      withInsights,
      ID_SHAPE,
    ),
    ({ id }) =>
      run(async (ctx) => toolResult(await ctx.api.getRecordingWithInsights(id)), withInsights),
  );

  server.registerTool(
    "get_insight_content",
    config(
      "Get insight content",
      "Gets the content of one insight of a recording " +
        "(GET /recordings/{id}/insights/{insightId}). insightId is e.g. systemSummaries[].id " +
        "from get_recording_insights. That tool already returns the insight text inline, so this " +
        `one is needed only when a usable entry's inline text is missing or null. ${RECAP_RULE} ${CONTENT_RULE}`,
      insights,
      { ...ID_SHAPE, insightId: idField("Insight id, e.g. systemSummaries[].id") },
    ),
    ({ id, insightId }) =>
      run(async (ctx) => toolResult(await ctx.api.getInsightContent(id, insightId)), insights),
  );

  server.registerTool(
    "get_template_content",
    config(
      "Get recap template content",
      "Gets the content of one recap template of a recording " +
        `(GET /recordings/{id}/templates/{templateId}). ${TEMPLATE_ID_RULE} ${CONTENT_RULE}`,
      insights,
      {
        ...ID_SHAPE,
        templateId: idField(
          "systemTemplates[].id from get_recording_insights (not its templateId field)",
        ),
      },
    ),
    ({ id, templateId }) =>
      run(async (ctx) => toolResult(await ctx.api.getTemplateContent(id, templateId)), insights),
  );

  server.registerTool(
    "get_transcript",
    config(
      "Get a transcript",
      "Gets a recording's transcript (GET /recordings/{id}/transcript). Returns " +
        'speaker-labelled plain text ("[hh:mm:ss] Speaker: text" per speaker turn; a long turn ' +
        "gets a new timestamped line about every minute) by default, or the " +
        `raw WebVTT with format: "vtt". ${TRANSCRIPT_RULE}`,
      vtt,
      {
        ...ID_SHAPE,
        format: z
          .enum(["text", "vtt"])
          .optional()
          .describe('"text" (default): speaker-labelled text; "vtt": raw WebVTT'),
      },
    ),
    ({ id, format }) =>
      run(async (ctx) => {
        const raw = await ctx.api.getTranscript(id);
        if (!raw.trim()) return textResult(EMPTY_TRANSCRIPT);
        if (format === "vtt") return textResult(raw);
        return textResult(vttToText(raw) || NO_CUE_TEXT);
      }, vtt),
  );
}

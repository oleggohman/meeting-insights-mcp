// WebVTT -> speaker-labelled plain text.
//
// Output: one line per speaker turn, `[hh:mm:ss] Speaker: text`, using the
// cue start time truncated to whole seconds. Consecutive cues of the same
// speaker are merged into one line that keeps the first cue's timestamp; a
// merged line is closed once it spans MAX_TURN_SECONDS or would exceed
// MAX_TURN_CHARS, so a long monologue keeps regular timestamps. A cue with
// several `<v>` spans gives one line per span. Cues without a `<v>` voice tag
// render as `[hh:mm:ss] text` and are never merged (the speaker is unknown).
// Cues that are empty after tag stripping are dropped. Header, NOTE, STYLE
// and REGION blocks are skipped.

/** A merged turn gets a new line once it started this many seconds ago. */
export const MAX_TURN_SECONDS = 60;
/** A cue is not merged into a turn when the line would grow beyond this many characters. */
export const MAX_TURN_CHARS = 1000;

// Cue timing: start time, optionally with hours, then `-->`.
const TIMING = /^((?:(\d+):)?(\d{2}):(\d{2})\.\d{3})\s+-->\s+\S+/;
// Voice tag `<v Name>` or `<v.class Name>`; the closing `</v>` is optional.
const VOICE = /<v(?:\.[^\s>]*)?\s+([^>]*)>/g;
const TAG = /<[^>]*>/g;
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};
const ENTITY = /&(?:amp|lt|gt|nbsp|quot|apos|#39);/g;

// Single pass so `&amp;lt;` decodes to `&lt;`, not `<`.
function decodeEntities(text: string): string {
  return text.replace(ENTITY, (entity) => ENTITIES[entity] ?? entity);
}

function clean(text: string): string {
  return decodeEntities(text.replace(TAG, "")).replace(/\s+/g, " ").trim();
}

function formatTimestamp(hours: string | undefined, minutes: string, seconds: string): string {
  return `[${(hours ?? "0").padStart(2, "0")}:${minutes}:${seconds}]`;
}

interface Segment {
  speaker: string | undefined;
  text: string;
}

interface Turn extends Segment {
  timestamp: string;
  /** Start of the turn in whole seconds, for the MAX_TURN_SECONDS cap. */
  seconds: number;
}

/**
 * One segment per `<v>` span of a cue payload, so each speaker of a multi-voice cue keeps their
 * own words. Text before the first span stays with it; a payload without a span has no speaker.
 */
function segments(payload: string): Segment[] {
  const voices = [...payload.matchAll(VOICE)];
  if (voices.length === 0) return [{ speaker: undefined, text: clean(payload) }];
  return voices.map((voice, i) => ({
    speaker: clean(voice[1]!) || undefined,
    text: clean(payload.slice(i === 0 ? 0 : voice.index, voices[i + 1]?.index)),
  }));
}

/** Converts a WebVTT document to `[hh:mm:ss] Speaker: text` lines. Returns "" when there are no cues. */
export function vttToText(vtt: string): string {
  const blocks = vtt
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n(?:[ \t]*\n)+/);
  const turns: Turn[] = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    const first = lines[0]?.trim() ?? "";
    if (/^(WEBVTT|NOTE|STYLE|REGION)(\s|$)/.test(first)) continue;

    // The timing line is the first or (after a cue identifier) the second line.
    const timingIndex = lines.findIndex((line) => line.includes("-->"));
    if (timingIndex < 0 || timingIndex > 1) continue;
    const timing = TIMING.exec(lines[timingIndex]!.trim());
    if (!timing) continue;

    const timestamp = formatTimestamp(timing[2], timing[3]!, timing[4]!);
    const seconds = Number(timing[2] ?? 0) * 3600 + Number(timing[3]) * 60 + Number(timing[4]);
    for (const { speaker, text } of segments(lines.slice(timingIndex + 1).join(" "))) {
      if (!text) continue;
      const previous = turns.at(-1);
      if (
        speaker !== undefined &&
        previous?.speaker === speaker &&
        seconds - previous.seconds < MAX_TURN_SECONDS &&
        previous.text.length + 1 + text.length <= MAX_TURN_CHARS
      ) {
        previous.text += ` ${text}`;
        continue;
      }
      turns.push({ timestamp, seconds, speaker, text });
    }
  }

  return turns
    .map(({ timestamp, speaker, text }) =>
      speaker === undefined ? `${timestamp} ${text}` : `${timestamp} ${speaker}: ${text}`,
    )
    .join("\n");
}

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { vttToText } from "../src/transcript.js";

const fixture = readFileSync(new URL("./fixtures/transcript.vtt", import.meta.url), "utf8");

describe("vttToText", () => {
  it("converts the spec example (<v> without closing tag)", () => {
    expect(vttToText(fixture)).toBe("[00:00:00] User One: Good morning, everyone.");
  });

  it("handles <v Speaker> with a closing </v>", () => {
    const vtt = "WEBVTT\n\n00:01:05.500 --> 00:01:07.000\n<v Jane Doe>Hello there.</v>\n";
    expect(vttToText(vtt)).toBe("[00:01:05] Jane Doe: Hello there.");
  });

  it("reads the speaker from a voice tag with classes", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v.loud Jane Doe>Hi</v>\n";
    expect(vttToText(vtt)).toBe("[00:00:01] Jane Doe: Hi");
  });

  it("ignores numeric and named cue identifiers", () => {
    const vtt = [
      "WEBVTT",
      "",
      "1",
      "00:00:01.000 --> 00:00:02.000",
      "<v A>one",
      "",
      "cue-two",
      "00:00:03.000 --> 00:00:04.000",
      "<v B>two",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe("[00:00:01] A: one\n[00:00:03] B: two");
  });

  it("skips NOTE, STYLE and REGION blocks and header metadata", () => {
    const vtt = [
      "WEBVTT - some title",
      "Kind: captions",
      "",
      "NOTE this is a comment",
      "with a second line --> that looks like a timing",
      "",
      "STYLE",
      "::cue { color: red }",
      "",
      "REGION",
      "id:r1",
      "",
      "00:00:01.000 --> 00:00:02.000 align:start position:10%",
      "<v A>kept",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe("[00:00:01] A: kept");
  });

  it("merges consecutive cues of the same speaker keeping the first timestamp", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:02.000",
      "<v A>first",
      "",
      "00:00:02.000 --> 00:00:03.000",
      "<v A>second</v>",
      "",
      "00:00:04.000 --> 00:00:05.000",
      "<v B>other",
      "",
      "00:00:06.000 --> 00:00:07.000",
      "<v A>again",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe(
      "[00:00:01] A: first second\n[00:00:04] B: other\n[00:00:06] A: again",
    );
  });

  it("starts a new line once a merged turn spans 60 s, so a monologue keeps timestamps", () => {
    const cue = (start: string, text: string) => `${start}.000 --> ${start}.900\n<v A>${text}`;
    const vtt = [
      "WEBVTT",
      cue("00:00:00", "one"),
      cue("00:00:30", "two"),
      cue("00:00:59", "three"),
      cue("00:01:00", "four"),
      cue("00:01:40", "five"),
      cue("01:02:00", "six"),
    ].join("\n\n");
    expect(vttToText(vtt)).toBe(
      ["[00:00:00] A: one two three", "[00:01:00] A: four five", "[01:02:00] A: six"].join("\n"),
    );
  });

  it("starts a new line once a merged turn would exceed 1000 characters", () => {
    const words = "word ".repeat(80).trim(); // 399 characters
    const cue = (second: number) => `00:00:0${second}.000 --> 00:00:0${second}.900\n<v A>${words}`;
    const lines = vttToText(["WEBVTT", cue(1), cue(2), cue(3), cue(4)].join("\n\n")).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`[00:00:01] A: ${words} ${words}`);
    expect(lines[1]).toBe(`[00:00:03] A: ${words} ${words}`);
    for (const line of lines)
      expect(line.length).toBeLessThanOrEqual(1000 + "[00:00:00] A: ".length);
  });

  it("attributes each <v> span of a multi-voice cue to its own speaker", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:05.000",
      "<v A>Shall we start?</v> <v B>Yes,",
      "go ahead.</v>",
      "",
      "00:00:06.000 --> 00:00:07.000",
      "<v B>Thanks.",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe(
      "[00:00:01] A: Shall we start?\n[00:00:01] B: Yes, go ahead. Thanks.",
    );
  });

  it("keeps text before the first <v> span with that span", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n- <v A>hello</v> <v B>hi</v>\n";
    expect(vttToText(vtt)).toBe("[00:00:01] A: - hello\n[00:00:01] B: hi");
  });

  it("formats timestamps as [hh:mm:ss], truncating milliseconds", () => {
    const vtt = [
      "WEBVTT",
      "",
      "01:02:03.999 --> 01:02:05.000",
      "<v A>long",
      "",
      "12:34.567 --> 12:35.000",
      "<v B>no hours",
      "",
      "100:00:00.000 --> 100:00:01.000",
      "<v C>very long",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe(
      "[01:02:03] A: long\n[00:12:34] B: no hours\n[100:00:00] C: very long",
    );
  });

  it("renders cues without a speaker as [hh:mm:ss] text and does not merge them", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:02.000",
      "plain one",
      "",
      "00:00:02.000 --> 00:00:03.000",
      "plain two",
      "",
      "00:00:04.000 --> 00:00:05.000",
      "<v A>speaker",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe(
      "[00:00:01] plain one\n[00:00:02] plain two\n[00:00:04] A: speaker",
    );
  });

  it("joins multi-line cue payloads with a space", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v A>line one\nline two\n";
    expect(vttToText(vtt)).toBe("[00:00:01] A: line one line two");
  });

  it("strips other inline tags and inner timestamps", () => {
    const vtt =
      "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n" +
      "<v A><c.yellow>Hi</c> <i>you</i> <b>all</b> <00:00:02.000><u>there</u> <ruby>x<rt>y</rt></ruby>\n";
    expect(vttToText(vtt)).toBe("[00:00:01] A: Hi you all there xy");
  });

  it("decodes basic HTML entities once, after stripping tags", () => {
    const vtt =
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" +
      "<v A>R&amp;D &lt;b&gt;bold&lt;/b&gt; a&nbsp;b &amp;lt; &quot;q&quot; it&#39;s\n";
    expect(vttToText(vtt)).toBe('[00:00:01] A: R&D <b>bold</b> a b &lt; "q" it\'s');
  });

  it("decodes entities in the speaker name", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Smith &amp; Co>hi\n";
    expect(vttToText(vtt)).toBe("[00:00:01] Smith & Co: hi");
  });

  it("skips cues whose text is empty after stripping", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:02.000",
      "<v A></v>",
      "",
      "00:00:03.000 --> 00:00:04.000",
      "<v A>real",
      "",
    ].join("\n");
    expect(vttToText(vtt)).toBe("[00:00:03] A: real");
  });

  it("returns an empty string for empty input or a header only", () => {
    expect(vttToText("")).toBe("");
    expect(vttToText("WEBVTT\n")).toBe("");
    expect(vttToText("WEBVTT\n\nNOTE nothing here\n")).toBe("");
  });

  it("handles CRLF line endings and a BOM", () => {
    const vtt =
      "\uFEFFWEBVTT\r\n\r\n1\r\n00:00:01.000 --> 00:00:02.000\r\n<v A>one\r\n\r\n" +
      "2\r\n00:00:02.000 --> 00:00:03.000\r\n<v A>two\r\n";
    expect(vttToText(vtt)).toBe("[00:00:01] A: one two");
  });

  it("treats an empty voice name as no speaker", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v >hi\n";
    expect(vttToText(vtt)).toBe("[00:00:01] hi");
  });

  it("accepts whitespace-only separator lines between cues", () => {
    const vtt =
      "WEBVTT\n \n00:00:01.000 --> 00:00:02.000\n<v A>one\n\t\n00:00:03.000 --> 00:00:04.000\n<v B>two\n";
    expect(vttToText(vtt)).toBe("[00:00:01] A: one\n[00:00:03] B: two");
  });

  it("skips blocks with a malformed timing line", () => {
    const vtt = "WEBVTT\n\ngarbage --> more garbage\n<v A>x\n\n00:00:05.000 --> 00:00:06.000\nok\n";
    expect(vttToText(vtt)).toBe("[00:00:05] ok");
  });
});

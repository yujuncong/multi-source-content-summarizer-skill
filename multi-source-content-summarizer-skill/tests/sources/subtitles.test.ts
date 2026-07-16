import { describe, expect, it } from "vitest";
import { parseTimedSubtitles } from "../../src/sources/subtitles.js";

describe("timed subtitle parsing", () => {
  it("parses bounded VTT and SRT cues into transcript segments", () => {
    expect(parseTimedSubtitles("WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nFirst <b>point</b>\n\n00:00:03.000 --> 00:00:04.000\nSecond", "vtt")).toEqual([
      { startMs: 1_000, endMs: 2_500, text: "First point" },
      { startMs: 3_000, endMs: 4_000, text: "Second" },
    ]);
    expect(parseTimedSubtitles("1\n00:00:01,000 --> 00:00:02,000\nSRT point\n", "srt")).toEqual([{ startMs: 1_000, endMs: 2_000, text: "SRT point" }]);
  });

  it("rejects malformed, reversed, and oversized subtitle input", () => {
    expect(() => parseTimedSubtitles("WEBVTT\n\n00:00:02.000 --> 00:00:01.000\nbad", "vtt")).toThrow(expect.objectContaining({ code: "SUBTITLE_INVALID" }));
    expect(() => parseTimedSubtitles("x".repeat(1025), "vtt", { maxBytes: 1024 })).toThrow(expect.objectContaining({ code: "SUBTITLE_TOO_LARGE" }));
  });
});

import { describe, expect, it } from "vitest";

import type { EvidenceBundle, FrameEvidence, JobRequest, SourceDescriptor, TranscriptSegment } from "../../src/domain/contracts.js";
import { createEvidenceItem } from "../../src/evidence/model.js";
import { buildVisualIndex, searchVisualIndex, selectVisualEvidence, shouldRunVisualRetrieval } from "../../src/visual/retrieval.js";

const source: SourceDescriptor = {
  kind: "local",
  contentId: "video-1",
  title: "Visual lesson",
  canProcess: true,
  media: "video",
  version: { hash: "video-hash" },
};
const sourceId = "local:video-1@hash:video-hash";
const config = {
  autoEnabled: true,
  maxEntries: 10,
  maxResults: 2,
  intentTerms: ["chart", "screen", "界面"],
};
const frames: FrameEvidence[] = [
  { timestampMs: 12_000, path: "C:\\private\\frame-12.jpg", score: 0.9, ocrText: "Export chart", reason: ["chapter"] },
  { timestampMs: 44_000, path: "C:\\private\\frame-44.jpg", score: 0.8, ocrText: "Monthly metrics", reason: ["chapter"] },
  { timestampMs: 75_000, path: "C:\\private\\frame-75.jpg", score: 0.7, ocrText: "Closing slide", reason: ["chapter"] },
];
const transcript: TranscriptSegment[] = [
  { startMs: 10_000, endMs: 14_000, text: "Click export to save the chart." },
  { startMs: 42_000, endMs: 46_000, text: "The export chart confirms the monthly result." },
  { startMs: 73_000, endMs: 77_000, text: "That concludes the lesson." },
];

function request(mode: "disabled" | "auto" | "required" = "auto"): JobRequest {
  return {
    summaryInstructions: "Explain the chart on the screen",
    obsidian: { project: "Research", tags: [] },
    screenshots: { policy: "key", maxCount: 3 },
    visualRetrieval: { mode },
  };
}

function evidence(): EvidenceBundle {
  const items = frames.flatMap((frame, index) => {
    const locator = { type: "media" as const, startMs: frame.timestampMs, endMs: frame.timestampMs, frameId: `frame-${index + 1}` };
    return [
      createEvidenceItem({ sourceId, kind: "frame", locator, provenance: "extracted" }),
      createEvidenceItem({ sourceId, kind: "ocr", text: frame.ocrText, locator, provenance: "extracted" }),
    ];
  });
  return { sourceId, items, degraded: [] };
}

describe("visual evidence retrieval", () => {
  it("runs auto only for an authorized video with visual intent and usable frames", () => {
    expect(shouldRunVisualRetrieval({ source, request: request(), frames, config })).toEqual({ run: true, query: "Explain the chart on the screen" });
    expect(shouldRunVisualRetrieval({ source, request: { ...request(), summaryInstructions: "Summarize the interview" }, frames, config })).toEqual({ run: false, reason: "VISUAL_RETRIEVAL_NOT_REQUESTED" });
    expect(shouldRunVisualRetrieval({ source, request: { ...request(), screenshots: { policy: "none", maxCount: 0 } }, frames, config })).toEqual({ run: false, reason: "VISUAL_RETRIEVAL_UNAVAILABLE" });
  });

  it("ranks OCR and neighboring transcript matches stably without retaining local paths", () => {
    const index = buildVisualIndex({ evidence: evidence(), transcript, maxEntries: 10 });

    expect(index.filter((entry) => entry.timestampMs === 12_000)).toHaveLength(1);
    expect(searchVisualIndex(index, "export chart", 2).map((item) => item.timestampMs)).toEqual([12_000, 44_000]);
    expect(JSON.stringify(index)).not.toContain("C:\\private");
  });

  it("rejects selected visual evidence that does not belong to the current bundle", () => {
    expect(() => selectVisualEvidence({
      source,
      request: request(),
      frames,
      transcript,
      evidence: evidence(),
      config,
      selectedEvidenceIds: ["ev_foreign"],
    })).toThrow(/visual evidence/i);
  });
});

import { describe, expect, it } from "vitest";

import { createEvidenceItem } from "../../src/evidence/model.js";

describe("createEvidenceItem", () => {
  it("creates a stable identifier for the same normalized evidence", () => {
    const input = {
      sourceId: "source-1",
      kind: "document-block" as const,
      locator: { type: "document" as const, pageNumber: 3, blockId: "paragraph-2" },
      text: "  A claim\nwith   irregular spacing.  ",
      confidence: 0.9,
      provenance: "extracted" as const,
    };

    const first = createEvidenceItem(input);
    const second = createEvidenceItem(input);

    expect(first.id).toMatch(/^ev_[a-f0-9]{32}$/);
    expect(second.id).toBe(first.id);
    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.text).toBe("A claim with irregular spacing.");
  });

  it("changes the identifier when the locator changes", () => {
    const pageOne = createEvidenceItem({
      sourceId: "source-1",
      kind: "document-block",
      locator: { type: "document", pageNumber: 1, blockId: "paragraph-1" },
      text: "Same content",
      provenance: "extracted",
    });
    const pageTwo = createEvidenceItem({
      sourceId: "source-1",
      kind: "document-block",
      locator: { type: "document", pageNumber: 2, blockId: "paragraph-1" },
      text: "Same content",
      provenance: "extracted",
    });

    expect(pageTwo.id).not.toBe(pageOne.id);
  });

  it("rejects an invalid document page", () => {
    expect(() =>
      createEvidenceItem({
        sourceId: "source-1",
        kind: "document-block",
        locator: { type: "document", pageNumber: 0 },
        text: "Invalid page",
        provenance: "extracted",
      }),
    ).toThrow(/pageNumber/i);
  });

  it("rejects a reversed media time range", () => {
    expect(() =>
      createEvidenceItem({
        sourceId: "source-1",
        kind: "transcript-segment",
        locator: { type: "media", startMs: 2_000, endMs: 1_000 },
        text: "Invalid timing",
        provenance: "extracted",
      }),
    ).toThrow(/endMs/i);
  });

  it("rejects an out-of-range or reversed bounding box", () => {
    expect(() =>
      createEvidenceItem({
        sourceId: "source-1",
        kind: "document-block",
        locator: {
          type: "document",
          pageNumber: 1,
          blockId: "image-1",
          bbox: [0.8, 0.1, 0.2, 1.1],
        },
        text: "Invalid box",
        provenance: "extracted",
      }),
    ).toThrow(/bbox/i);
  });
});

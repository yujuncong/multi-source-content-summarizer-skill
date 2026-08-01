import { describe, expect, it } from "vitest";

import { createEvidenceItem } from "../../src/evidence/model.js";
import { buildEvidenceBundle } from "../../src/evidence/normalize.js";
import type { AcquiredSource, SourceDescriptor } from "../../src/domain/contracts.js";

describe("createEvidenceItem", () => {
  it("creates a stable identifier for the same normalized evidence", () => {
    const input = {
      sourceId: "source-1",
      kind: "document-paragraph" as const,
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
      kind: "document-paragraph",
      locator: { type: "document", pageNumber: 1, blockId: "paragraph-1" },
      text: "Same content",
      provenance: "extracted",
    });
    const pageTwo = createEvidenceItem({
      sourceId: "source-1",
      kind: "document-paragraph",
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
        kind: "document-paragraph",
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
        kind: "document-image",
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

describe("buildEvidenceBundle", () => {
  const source: SourceDescriptor = {
    kind: "baidu",
    contentId: "42",
    title: "Evidence lesson",
    canonicalUrl: "https://pan.baidu.com/disk/main",
    canProcess: true,
    media: "mixed",
    version: { hash: "source-hash" },
  };

  it("normalizes document blocks, words, frames, OCR, and source text without local paths", async () => {
    const jobDirectory = "C:\\private\\jobs\\job-42";
    const documentPath = `${jobDirectory}\\note.pdf`;
    const framePath = `${jobDirectory}\\frame-1000.jpg`;
    const acquired: AcquiredSource = {
      descriptor: source,
      files: [documentPath],
      artifacts: [
        {
          kind: "document",
          path: documentPath,
          format: "pdf",
          provenance: "original",
          structure: {
            format: "pdf",
            text: "Document claim",
            blocks: [
              {
                blockId: "pdf-p1-b1",
                kind: "paragraph",
                pageNumber: 1,
                text: "Document claim",
              },
            ],
            degraded: [],
          },
        },
        {
          kind: "text",
          text: "Platform note",
          path: documentPath,
          provenance: "platform-api",
        },
      ],
    };

    const bundle = await buildEvidenceBundle({
      source,
      acquired,
      transcript: [
        {
          startMs: 0,
          endMs: 2_000,
          text: "Spoken claim",
          alignment: "native",
          words: [{ startMs: 250, endMs: 750, text: "Spoken" }],
        },
      ],
      frames: [
        {
          timestampMs: 1_000,
          path: framePath,
          score: 0.9,
          ocrText: "Slide title",
          reason: ["chapter"],
        },
      ],
      signal: new AbortController().signal,
    });

    expect(bundle.items.map((item) => item.kind)).toEqual(
      expect.arrayContaining([
        "document-paragraph",
        "transcript-segment",
        "transcript-word",
        "frame",
        "ocr",
        "platform-text",
      ]),
    );
    expect(JSON.stringify(bundle)).not.toContain(jobDirectory);
    expect(new Set(bundle.items.map((item) => item.id)).size).toBe(bundle.items.length);
    expect(bundle.items.find((item) => item.kind === "frame")?.retainedAssetPath).toBe(
      framePath,
    );
  });

  it("records degraded image OCR without failing unrelated text evidence", async () => {
    const imagePath = "C:\\private\\jobs\\job-42\\scan.png";
    const imageAcquired: AcquiredSource = {
      descriptor: source,
      files: [imagePath],
      artifacts: [
        {
          kind: "document",
          path: imagePath,
          format: "image",
          provenance: "original",
          structure: {
            format: "image",
            text: "",
            blocks: [],
            degraded: [
              {
                code: "DOCUMENT_STRUCTURE_DEGRADED",
                message: "Image OCR is unavailable",
              },
            ],
          },
        },
        { kind: "text", text: "Unrelated note", provenance: "platform-api" },
      ],
    };

    const bundle = await buildEvidenceBundle({
      source,
      acquired: imageAcquired,
      transcript: [],
      frames: [],
      signal: new AbortController().signal,
      ocrEngine: { async recognize() { throw new Error("OCR binary unavailable"); } },
    });

    expect(bundle.degraded).toEqual([
      {
        code: "DOCUMENT_STRUCTURE_DEGRADED",
        message: "Image OCR was unavailable; other evidence remains usable",
      },
    ]);
    expect(bundle.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "platform-text" })]),
    );
  });
});

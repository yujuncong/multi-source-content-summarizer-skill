import { createHash } from "node:crypto";

import type {
  AcquiredSource,
  AcquisitionArtifact,
  EvidenceBundle,
  EvidenceItem,
  EvidenceKind,
  FrameEvidence,
  SourceDescriptor,
  TranscriptSegment,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { OcrEngine } from "../media/ocr.js";
import { createEvidenceItem } from "./model.js";

export interface BuildEvidenceInput {
  source: SourceDescriptor;
  acquired: AcquiredSource;
  transcript: readonly TranscriptSegment[];
  frames: readonly FrameEvidence[];
  signal: AbortSignal;
  ocrEngine?: OcrEngine;
}

function stableSourceId(source: SourceDescriptor): string {
  const version = source.version;
  const bestVersion = version?.hash
    ? `hash:${version.hash}`
    : version?.etag
      ? `etag:${version.etag}`
      : version?.modifiedAt
        ? `modified:${version.modifiedAt}`
        : version?.id
          ? `id:${version.id}`
          : version?.sizeBytes !== undefined
            ? `size:${version.sizeBytes}`
            : "unversioned";
  return `${source.kind}:${source.contentId}@${bestVersion}`;
}

function withRetainedAsset(item: EvidenceItem, retainedAssetPath: string): EvidenceItem {
  Object.defineProperty(item, "retainedAssetPath", {
    value: retainedAssetPath,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return item;
}

function documentKind(kind: "heading" | "paragraph" | "list" | "table" | "image"): EvidenceKind {
  if (kind === "heading") return "document-heading";
  if (kind === "table") return "document-table";
  if (kind === "image") return "document-image";
  return "document-paragraph";
}

function documentEvidence(
  sourceId: string,
  artifacts: readonly AcquisitionArtifact[],
): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind !== "document") continue;
    const provenance = artifact.provenance === "original" ? "original" : "extracted";
    if (artifact.format === "image" && !artifact.structure?.blocks.length) {
      const item = createEvidenceItem({
        sourceId,
        kind: "document-image",
        locator: { type: "document", blockId: "image-1" },
        provenance,
      });
      items.push(withRetainedAsset(item, artifact.path));
      continue;
    }
    for (const block of artifact.structure?.blocks ?? []) {
      items.push(
        createEvidenceItem({
          sourceId,
          kind: documentKind(block.kind),
          ...(block.text ? { text: block.text } : {}),
          locator: {
            type: "document",
            blockId: block.blockId,
            ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
            ...(block.bbox ? { bbox: block.bbox } : {}),
          },
          provenance,
        }),
      );
    }
  }
  return items;
}

function transcriptEvidence(
  sourceId: string,
  transcript: readonly TranscriptSegment[],
): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const segment of transcript) {
    items.push(
      createEvidenceItem({
        sourceId,
        kind: "transcript-segment",
        text: segment.text,
        locator: {
          type: "media",
          startMs: segment.startMs,
          endMs: segment.endMs,
          ...(segment.speaker ? { speaker: segment.speaker } : {}),
        },
        ...(segment.confidence !== undefined ? { confidence: segment.confidence } : {}),
        provenance: "extracted",
      }),
    );
    for (const word of segment.words ?? []) {
      items.push(
        createEvidenceItem({
          sourceId,
          kind: "transcript-word",
          text: word.text,
          locator: {
            type: "media",
            startMs: word.startMs,
            endMs: word.endMs,
            ...(word.speaker ?? segment.speaker
              ? { speaker: word.speaker ?? segment.speaker }
              : {}),
          },
          ...(word.confidence !== undefined ? { confidence: word.confidence } : {}),
          provenance: "extracted",
        }),
      );
    }
  }
  return items;
}

function frameEvidence(sourceId: string, frames: readonly FrameEvidence[]): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const [index, frame] of frames.entries()) {
    const frameId = `frame-${String(index + 1).padStart(4, "0")}`;
    const locator = {
      type: "media" as const,
      startMs: Math.round(frame.timestampMs),
      endMs: Math.round(frame.timestampMs),
      frameId,
    };
    items.push(
      withRetainedAsset(
        createEvidenceItem({
          sourceId,
          kind: "frame",
          locator,
          confidence: Math.max(0, Math.min(1, frame.score)),
          provenance: "extracted",
        }),
        frame.path,
      ),
    );
    if (frame.ocrText.trim()) {
      items.push(
        withRetainedAsset(
          createEvidenceItem({
            sourceId,
            kind: "ocr",
            text: frame.ocrText,
            locator,
            provenance: "extracted",
          }),
          frame.path,
        ),
      );
    }
  }
  return items;
}

function textEvidence(sourceId: string, acquired: AcquiredSource): EvidenceItem[] {
  const artifacts = acquired.artifacts?.filter((artifact) => artifact.kind === "text") ?? [];
  const texts = artifacts.length
    ? artifacts.map((artifact) => ({ text: artifact.text, provenance: artifact.provenance }))
    : acquired.text
      ? [{ text: acquired.text, provenance: "original" as const }]
      : [];
  const items = texts.map(({ text, provenance }, index) => {
    const kind: EvidenceKind = provenance === "web" ? "web-text" : "platform-text";
    return createEvidenceItem({
      sourceId,
      kind,
      text,
      locator:
        provenance === "web" && acquired.descriptor.canonicalUrl
          ? {
              type: "web",
              canonicalUrl: acquired.descriptor.canonicalUrl,
              quoteHash: createHash("sha256").update(text).digest("hex"),
            }
          : {
              type: "platform",
              contentId: acquired.descriptor.contentId,
              itemId: `text-${index + 1}`,
            },
      provenance:
        provenance === "platform-api"
          ? "platform"
          : provenance === "original"
            ? "original"
            : "extracted",
    });
  });

  if (acquired.sourceContext) {
    items.push(
      createEvidenceItem({
        sourceId,
        kind: "platform-text",
        text: JSON.stringify({ sourceContext: acquired.sourceContext }),
        locator: {
          type: "platform",
          contentId: acquired.descriptor.contentId,
          itemId: "source-context",
        },
        provenance: "platform",
      }),
    );
  }
  return items;
}

function collectDegradation(acquired: AcquiredSource): EvidenceBundle["degraded"] {
  const unique = new Map<string, { code: string; message: string }>();
  for (const artifact of acquired.artifacts ?? []) {
    if (artifact.kind !== "document") continue;
    for (const degraded of artifact.structure?.degraded ?? []) {
      unique.set(`${degraded.code}\0${degraded.message}`, degraded);
    }
  }
  return [...unique.values()];
}

function compareEvidence(left: EvidenceItem, right: EvidenceItem): number {
  const typeOrder = { document: 0, media: 1, web: 2, platform: 3 } as const;
  const typeDifference = typeOrder[left.locator.type] - typeOrder[right.locator.type];
  if (typeDifference) return typeDifference;
  if (left.locator.type === "document" && right.locator.type === "document") {
    const pageDifference = (left.locator.pageNumber ?? 0) - (right.locator.pageNumber ?? 0);
    if (pageDifference) return pageDifference;
    const blockDifference = left.locator.blockId.localeCompare(right.locator.blockId);
    if (blockDifference) return blockDifference;
  }
  if (left.locator.type === "media" && right.locator.type === "media") {
    const timeDifference = left.locator.startMs - right.locator.startMs;
    if (timeDifference) return timeDifference;
    const endDifference = (left.locator.endMs ?? left.locator.startMs) -
      (right.locator.endMs ?? right.locator.startMs);
    if (endDifference) return endDifference;
  }
  const kindDifference = left.kind.localeCompare(right.kind);
  return kindDifference || left.id.localeCompare(right.id);
}

function unsafeOrCancelled(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return error instanceof AppError && /(?:PATH.*UNSAFE|UNSAFE.*PATH)/.test(error.code);
}

export async function buildEvidenceBundle(
  input: BuildEvidenceInput,
): Promise<EvidenceBundle> {
  input.signal.throwIfAborted();
  const sourceId = stableSourceId(input.source);
  const artifacts = input.acquired.artifacts ?? [];
  const items = [
    ...documentEvidence(sourceId, artifacts),
    ...transcriptEvidence(sourceId, input.transcript),
    ...frameEvidence(sourceId, input.frames),
    ...textEvidence(sourceId, input.acquired),
  ];
  let degraded = collectDegradation(input.acquired);
  let completedImageOcr = 0;

  for (const [index, artifact] of artifacts
    .filter(
      (item): item is Extract<AcquisitionArtifact, { kind: "document" }> =>
        item.kind === "document" && item.format === "image",
    )
    .entries()) {
    input.signal.throwIfAborted();
    if (!input.ocrEngine) continue;
    try {
      const result = await input.ocrEngine.recognize(artifact.path, input.signal);
      input.signal.throwIfAborted();
      if (result.text.trim()) {
        const confidence = result.confidence > 1
          ? result.confidence / 100
          : result.confidence;
        items.push(
          withRetainedAsset(
            createEvidenceItem({
              sourceId,
              kind: "ocr",
              text: result.text,
              locator: {
                type: "document",
                blockId: `image-ocr-${index + 1}`,
              },
              confidence: Math.max(0, Math.min(1, confidence)),
              provenance: "extracted",
            }),
            artifact.path,
          ),
        );
        completedImageOcr += 1;
      }
    } catch (error) {
      if (unsafeOrCancelled(error, input.signal)) throw error;
      degraded = degraded.filter(
        (item) =>
          !(
            item.code === "DOCUMENT_STRUCTURE_DEGRADED" &&
            /image.*ocr|ocr.*image/i.test(item.message)
          ),
      );
      if (!degraded.some(
        (item) =>
          item.code === "DOCUMENT_STRUCTURE_DEGRADED" &&
          item.message === "Image OCR was unavailable; other evidence remains usable",
      )) {
        degraded.push({
          code: "DOCUMENT_STRUCTURE_DEGRADED",
          message: "Image OCR was unavailable; other evidence remains usable",
        });
      }
    }
  }

  if (completedImageOcr > 0) {
    degraded = degraded.filter(
      (item) => !/image.*ocr|ocr.*image/i.test(item.message),
    );
  }
  const unique = new Map(items.map((item) => [item.id, item]));
  return {
    sourceId,
    items: [...unique.values()].sort(compareEvidence),
    degraded,
  };
}

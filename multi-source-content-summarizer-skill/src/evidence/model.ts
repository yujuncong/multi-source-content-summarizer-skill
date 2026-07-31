import { createHash } from "node:crypto";

import type { EvidenceItem, EvidenceLocator } from "../domain/contracts.js";

export type {
  EvidenceBundle,
  EvidenceItem,
  EvidenceKind,
  EvidenceLocator,
} from "../domain/contracts.js";

function validateNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new TypeError(`Evidence ${field} must not be empty`);
  }
}

function validateLocator(locator: EvidenceLocator): void {
  if (locator.type === "media") {
    if (!Number.isInteger(locator.startMs) || locator.startMs < 0) {
      throw new TypeError("Evidence startMs must be a non-negative integer");
    }
    if (
      locator.endMs !== undefined &&
      (!Number.isInteger(locator.endMs) || locator.endMs < locator.startMs)
    ) {
      throw new TypeError("Evidence endMs must be an integer at or after startMs");
    }
    return;
  }

  if (locator.type === "document") {
    if (
      locator.pageNumber !== undefined &&
      (!Number.isInteger(locator.pageNumber) || locator.pageNumber < 1)
    ) {
      throw new TypeError("Evidence pageNumber must be a positive integer");
    }
    validateNonEmpty(locator.blockId, "blockId");
    if (
      locator.bbox &&
      (locator.bbox.some((value) => !Number.isFinite(value) || value < 0 || value > 1) ||
        locator.bbox[2] < locator.bbox[0] ||
        locator.bbox[3] < locator.bbox[1])
    ) {
      throw new TypeError("Evidence bbox must be normalized and ordered");
    }
    return;
  }

  if (locator.type === "web") {
    validateNonEmpty(locator.canonicalUrl, "canonicalUrl");
    validateNonEmpty(locator.quoteHash, "quoteHash");
    return;
  }

  validateNonEmpty(locator.contentId, "contentId");
}

export function createEvidenceItem(
  input: Omit<EvidenceItem, "id" | "contentHash">,
): EvidenceItem {
  validateNonEmpty(input.sourceId, "sourceId");
  validateLocator(input.locator);
  if (
    input.confidence !== undefined &&
    (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)
  ) {
    throw new TypeError("Evidence confidence must be between 0 and 1");
  }

  const normalizedText = input.text?.replace(/\s+/g, " ").trim();
  const contentHash = createHash("sha256").update(normalizedText ?? "").digest("hex");
  const identity = JSON.stringify({
    sourceId: input.sourceId,
    kind: input.kind,
    locator: input.locator,
    contentHash,
  });
  const id = `ev_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;

  const item: EvidenceItem = { ...input, contentHash, id };
  if (normalizedText) {
    item.text = normalizedText;
  } else {
    delete item.text;
  }
  return item;
}

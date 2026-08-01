import type {
  EvidenceBundle,
  EvidenceItem,
  FrameEvidence,
  JobRequest,
  ProcessingNote,
  SourceDescriptor,
  TranscriptSegment,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";

export interface VisualRetrievalConfig {
  autoEnabled: boolean;
  maxEntries: number;
  maxResults: number;
  intentTerms: readonly string[];
}

export interface VisualRetrievalInput {
  source: SourceDescriptor;
  request: JobRequest;
  frames: readonly FrameEvidence[];
  config: VisualRetrievalConfig;
}

export type VisualRetrievalDecision =
  | { run: true; query: string }
  | { run: false; reason: "VISUAL_RETRIEVAL_NOT_REQUESTED" | "VISUAL_RETRIEVAL_UNAVAILABLE" };

export interface VisualIndexEntry {
  timestampMs: number;
  evidenceIds: string[];
  ocrText: string;
  transcriptText: string;
}

export interface VisualIndexInput {
  evidence: EvidenceBundle;
  transcript: readonly TranscriptSegment[];
  maxEntries: number;
}

export interface VisualSearchResult {
  timestampMs: number;
  evidenceIds: string[];
  score: number;
}

export interface VisualSelectionInput extends VisualRetrievalInput {
  transcript: readonly TranscriptSegment[];
  evidence: EvidenceBundle;
  selectedEvidenceIds?: readonly string[];
}

export interface VisualSelection {
  frames: FrameEvidence[];
  evidence: EvidenceBundle;
  processingNote?: ProcessingNote;
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

function tokenize(value: string): string[] {
  const normalized = normalize(value);
  const latin = normalized.match(/[a-z0-9]+/g) ?? [];
  const cjk = normalized.match(/[\u3400-\u9fff]/g) ?? [];
  const cjkBigrams = cjk.slice(0, -1).map((item, index) => `${item}${cjk[index + 1]}`);
  return [...new Set([...latin, ...cjk, ...cjkBigrams])];
}

function hasVisualIntent(instructions: string, terms: readonly string[]): boolean {
  const normalizedInstructions = normalize(instructions);
  return terms.some((term) => normalizedInstructions.includes(normalize(term)));
}

function isVideo(source: SourceDescriptor): boolean {
  return source.media === "video" || source.media === "mixed";
}

export function shouldRunVisualRetrieval(input: VisualRetrievalInput): VisualRetrievalDecision {
  const visualRequest = input.request.visualRetrieval;
  if (!visualRequest || visualRequest.mode === "disabled") {
    return { run: false, reason: "VISUAL_RETRIEVAL_NOT_REQUESTED" };
  }

  const screenshotAuthorized = input.request.screenshots.policy !== "none" && input.request.screenshots.maxCount > 0;
  if (!screenshotAuthorized || !isVideo(input.source) || input.frames.length === 0) {
    return { run: false, reason: "VISUAL_RETRIEVAL_UNAVAILABLE" };
  }

  const query = visualRequest.query ?? input.request.summaryInstructions;
  if (visualRequest.mode === "auto" && (!input.config.autoEnabled || !hasVisualIntent(`${input.request.summaryInstructions}\n${visualRequest.query ?? ""}`, input.config.intentTerms))) {
    return { run: false, reason: "VISUAL_RETRIEVAL_NOT_REQUESTED" };
  }
  return { run: true, query };
}

type VisualEvidenceItem = EvidenceItem & {
  kind: "frame" | "ocr";
  locator: Extract<EvidenceItem["locator"], { type: "media" }>;
};

function isVisualEvidence(item: EvidenceItem): item is VisualEvidenceItem {
  return (item.kind === "frame" || item.kind === "ocr") && item.locator.type === "media";
}

function transcriptExcerpt(transcript: readonly TranscriptSegment[], timestampMs: number): string {
  return transcript
    .map((segment) => ({
      segment,
      distance: timestampMs < segment.startMs
        ? segment.startMs - timestampMs
        : timestampMs > segment.endMs
          ? timestampMs - segment.endMs
          : 0,
    }))
    .sort((left, right) => left.distance - right.distance || left.segment.startMs - right.segment.startMs)
    .slice(0, 2)
    .map(({ segment }) => segment.text.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 1_000);
}

export function buildVisualIndex(input: VisualIndexInput): VisualIndexEntry[] {
  const scenes = new Map<number, EvidenceItem[]>();
  for (const item of input.evidence.items) {
    if (!isVisualEvidence(item)) continue;
    const timestamp = item.locator.startMs;
    scenes.set(timestamp, [...(scenes.get(timestamp) ?? []), item]);
  }

  return [...scenes.entries()]
    .map(([timestampMs, items]) => ({
      timestampMs,
      evidenceIds: items.map((item) => item.id).sort(),
      ocrText: items.filter((item) => item.kind === "ocr").map((item) => item.text ?? "").filter(Boolean).join(" "),
      transcriptText: transcriptExcerpt(input.transcript, timestampMs),
    }))
    .sort((left, right) => left.timestampMs - right.timestampMs || left.evidenceIds.join("\0").localeCompare(right.evidenceIds.join("\0")))
    .slice(0, input.maxEntries);
}

function overlapScore(queryTokens: readonly string[], text: string, weight: number): number {
  const tokens = new Set(tokenize(text));
  return queryTokens.reduce((score, token) => score + (tokens.has(token) ? weight : 0), 0);
}

export function searchVisualIndex(index: readonly VisualIndexEntry[], query: string, maxResults: number): VisualSearchResult[] {
  const queryTokens = tokenize(query);
  if (!queryTokens.length) return [];
  return index
    .map((entry) => ({
      timestampMs: entry.timestampMs,
      evidenceIds: [...entry.evidenceIds],
      score: overlapScore(queryTokens, entry.ocrText, 3) + overlapScore(queryTokens, entry.transcriptText, 1),
    }))
    .filter((result) => result.score > 0)
    .sort((left, right) => right.score - left.score || left.timestampMs - right.timestampMs || left.evidenceIds.join("\0").localeCompare(right.evidenceIds.join("\0")))
    .slice(0, maxResults);
}

function unavailable(): never {
  throw new AppError({
    code: "VISUAL_RETRIEVAL_UNAVAILABLE",
    retryable: false,
    publicMessage: "Visual retrieval requires authorized video frames",
  });
}

function invalidEvidence(): never {
  throw new AppError({
    code: "VISUAL_EVIDENCE_INVALID",
    retryable: false,
    publicMessage: "Selected visual evidence is not available for this source",
  });
}

export function selectVisualEvidence(input: VisualSelectionInput): VisualSelection {
  const decision = shouldRunVisualRetrieval(input);
  const mode = input.request.visualRetrieval?.mode;
  if (!decision.run) {
    if (mode === "required" && decision.reason === "VISUAL_RETRIEVAL_UNAVAILABLE") unavailable();
    return {
      frames: [...input.frames],
      evidence: input.evidence,
      ...(mode === "auto"
        ? { processingNote: { code: "VISUAL_RETRIEVAL_SKIPPED", severity: "warning", message: `Visual retrieval skipped: ${decision.reason}` } }
        : {}),
    };
  }

  const index = buildVisualIndex({ evidence: input.evidence, transcript: input.transcript, maxEntries: input.config.maxEntries });
  const knownVisualEvidenceIds = new Set(index.flatMap((entry) => entry.evidenceIds));
  const selectedEvidenceIds = input.selectedEvidenceIds
    ? [...input.selectedEvidenceIds]
    : searchVisualIndex(index, decision.query, input.config.maxResults).flatMap((result) => result.evidenceIds);
  if (selectedEvidenceIds.some((id) => !knownVisualEvidenceIds.has(id))) invalidEvidence();

  const selectedScenes = index.filter((entry) => entry.evidenceIds.some((id) => selectedEvidenceIds.includes(id)));
  const selectedVisualEvidenceIds = new Set(selectedScenes.flatMap((entry) => entry.evidenceIds));
  const selectedTimestamps = new Map(selectedScenes.map((entry, index) => [entry.timestampMs, index]));
  const allVisualEvidenceIds = new Set(input.evidence.items.filter(isVisualEvidence).map((item) => item.id));

  return {
    frames: input.frames
      .filter((frame) => selectedTimestamps.has(frame.timestampMs))
      .sort((left, right) => selectedTimestamps.get(left.timestampMs)! - selectedTimestamps.get(right.timestampMs)! || left.timestampMs - right.timestampMs),
    evidence: {
      ...input.evidence,
      items: input.evidence.items.filter((item) => !allVisualEvidenceIds.has(item.id) || selectedVisualEvidenceIds.has(item.id)),
    },
    processingNote: {
      code: "VISUAL_RETRIEVAL_APPLIED",
      severity: "warning",
      message: `Visual retrieval selected ${selectedScenes.length} scene(s) using current-source evidence`,
    },
  };
}

import type { AppError } from "./errors.js";

export type SourceKind = "baidu" | "bilibili" | "x" | "web" | "local";
export type JobState =
  | "queued"
  | "acquiring"
  | "transcribing"
  | "analyzing"
  | "summarizing"
  | "publishing"
  | "completed"
  | "failed"
  | "cancelled";

export interface SourceDescriptor {
  kind: SourceKind;
  contentId: string;
  title: string;
  author?: string;
  canonicalUrl?: string;
  publishedAt?: string;
  canProcess: boolean;
  reason?: string;
  media: "video" | "audio" | "text" | "mixed";
  version?: { hash?: string; etag?: string; modifiedAt?: string; sizeBytes?: number; id?: string };
}

export interface JobRequest {
  summaryInstructions: string;
  obsidian: { project: string; tags: string[] };
  screenshots: { policy: "none" | "key" | "dense"; maxCount: number };
  sourceVersionHint?: string;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
  words?: TranscriptWord[];
  alignment?: TranscriptAlignment;
  language?: string;
  confidence?: number;
}

export interface TranscriptWord {
  startMs: number;
  endMs: number;
  text: string;
  confidence?: number;
  speaker?: string;
}

export type TranscriptAlignment = "native" | "aligned" | "estimated" | "unavailable";

export type EvidenceKind =
  | "transcript-segment"
  | "transcript-word"
  | "subtitle"
  | "document-heading"
  | "document-paragraph"
  | "document-table"
  | "document-image"
  | "frame"
  | "ocr"
  | "platform-text"
  | "web-text";

export type EvidenceLocator =
  | { type: "media"; startMs: number; endMs?: number; speaker?: string; frameId?: string }
  | {
      type: "document";
      pageNumber?: number;
      blockId: string;
      bbox?: readonly [number, number, number, number];
    }
  | { type: "web"; canonicalUrl: string; selector?: string; quoteHash: string }
  | { type: "platform"; contentId: string; itemId?: string };

export interface EvidenceItem {
  id: string;
  sourceId: string;
  kind: EvidenceKind;
  text?: string;
  locator: EvidenceLocator;
  confidence?: number;
  provenance: "platform" | "original" | "extracted" | "model-derived";
  contentHash: string;
  retainedAssetPath?: string;
}

export interface EvidenceBundle {
  sourceId: string;
  items: EvidenceItem[];
  degraded: Array<{ code: string; message: string }>;
}

export interface ProcessingNote {
  code: string;
  message: string;
  severity: "warning";
}

export type DocumentFormat = "pdf" | "docx" | "pptx" | "xlsx" | "image";
export type DocumentBlockKind = "heading" | "paragraph" | "list" | "table" | "image";

export interface DocumentBlock {
  blockId: string;
  kind: DocumentBlockKind;
  text?: string;
  pageNumber?: number;
  bbox?: [number, number, number, number];
}

export interface StructuredDocument {
  format: DocumentFormat;
  text: string;
  blocks: DocumentBlock[];
  degraded: Array<{ code: string; message: string }>;
}

export interface FrameEvidence {
  timestampMs: number;
  path: string;
  score: number;
  ocrText: string;
  reason: string[];
}

export interface KnowledgeCard {
  slug: string;
  title: string;
  summary: string;
  body: string;
  links: string[];
  provenance: "extracted" | "inferred" | "ambiguous";
  evidence: EvidenceReference[];
}

export interface EvidenceReference {
  evidenceId?: string;
  timestampMs?: number;
  endTimestampMs?: number;
  speaker?: string;
  pageNumber?: number;
  blockId?: string;
  framePath?: string;
  sourceQuote?: string;
}

export interface SummaryResult {
  abstract: string;
  abstractEvidence: EvidenceReference[];
  sections: Array<{
    title: string;
    body: string;
    evidence: EvidenceReference[];
  }>;
  cards: KnowledgeCard[];
  processingNotes?: ProcessingNote[];
}

export interface PublishContext {
  versionHash: string;
  transcriptReference?: string;
  project?: string;
  tags?: string[];
}

export interface PublishReceipt {
  sourceNote: string;
  cards: string[];
  retainedAttachments: string[];
  verified: boolean;
}

export interface AdapterInput {
  source: string;
  signal: AbortSignal;
  intent?: { screenshots: { requested: boolean; maxCount: number } };
}

export interface AcquiredSource {
  descriptor: SourceDescriptor;
  files: string[];
  text?: string;
  artifacts?: AcquisitionArtifact[];
  sourceContext?: {
    mediaAcquisition?: "metadata-only";
    media?: Array<{ mediaKey: string; type: string; url?: string }>;
  };
}

export type AcquisitionArtifact =
  | { kind: "media"; path: string; mediaType: "video" | "audio"; screenshotAuthorized: boolean }
  | { kind: "timed-subtitles"; path: string; format: "vtt" | "srt"; provenance: "platform" | "user" }
  | { kind: "text"; text: string; path?: string; provenance: "platform-api" | "web" | "local" | "original" | "exported" }
  | {
      kind: "document";
      path: string;
      format: DocumentFormat;
      provenance: "original" | "exported";
      structure?: StructuredDocument;
    };

export interface SourceConnector {
  /** @throws {AppError} */
  inspect(input: AdapterInput): Promise<SourceDescriptor>;
  /** @throws {AppError} */
  acquire(input: AdapterInput, targetDir: string): Promise<AcquiredSource>;
}

export interface TranscriptionProvider {
  /** @throws {AppError} */
  transcribe(input: { mediaPath: string; signal: AbortSignal }): Promise<TranscriptSegment[]>;
}

export interface VisionProvider {
  /** @throws {AppError} */
  analyze(input: { mediaPath: string; targetDir: string; signal: AbortSignal }): Promise<FrameEvidence[]>;
}

export interface SummaryProvider {
  /** @throws {AppError} */
  summarize(input: {
    source: SourceDescriptor;
    transcript: TranscriptSegment[];
    frames: FrameEvidence[];
    evidence?: EvidenceBundle;
    sourceText?: string;
    instructions?: string;
    signal: AbortSignal;
  }): Promise<SummaryResult>;
}

export interface OutputAdapter {
  /** @throws {AppError} */
  publish(input: {
    source: SourceDescriptor;
    summary: SummaryResult;
    signal: AbortSignal;
  }, context: PublishContext): Promise<PublishReceipt>;
}

export interface NotificationAdapter {
  /** @throws {AppError} */
  sendDigest(input: {
    completed: Array<{ source: SourceDescriptor; summary: SummaryResult }>;
    failed: Array<{ source?: SourceDescriptor; error: AppError }>;
    signal: AbortSignal;
  }): Promise<void>;
}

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
  timestampMs?: number;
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
  | { kind: "document"; path: string; format: "pdf" | "docx"; provenance: "original" | "exported" };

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

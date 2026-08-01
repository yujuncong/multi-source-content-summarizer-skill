import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { AcquiredSource, EvidenceBundle, FrameEvidence, JobState, PublishReceipt, SourceDescriptor, SummaryResult, TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { CollectionRepository } from "../collections/repository.js";
import type { JobRecord, JobRepository, OwnedArtifactInput } from "./repository.js";

const sourceSchema = z.object({
  kind: z.enum(["baidu", "bilibili", "x", "web", "local"]), contentId: z.string().min(1).max(4_096), title: z.string().min(1).max(16_384),
  author: z.string().max(4_096).optional(), canonicalUrl: z.string().url().max(8_192).optional(), publishedAt: z.string().max(128).optional(),
  canProcess: z.boolean(), reason: z.string().max(8_192).optional(), media: z.enum(["video", "audio", "text", "mixed"]),
  version: z.object({ hash: z.string().max(512).optional(), etag: z.string().max(512).optional(), modifiedAt: z.string().max(128).optional(), sizeBytes: z.number().int().nonnegative().optional(), id: z.string().max(512).optional() }).strict().optional(),
}).strict();
const degradationSchema = z.object({
  code: z.string().min(1).max(128).regex(/^[A-Z0-9_.-]+$/),
  message: z.string().min(1).max(8_192),
}).strict();
const bboxSchema = z.tuple([
  z.number().finite().min(0).max(1),
  z.number().finite().min(0).max(1),
  z.number().finite().min(0).max(1),
  z.number().finite().min(0).max(1),
]).superRefine((value, context) => {
  if (value[2] < value[0] || value[3] < value[1]) {
    context.addIssue({ code: "custom", message: "Document bounding box is reversed" });
  }
});
const documentBlockSchema = z.object({
  blockId: z.string().min(1).max(1_024),
  kind: z.enum(["heading", "paragraph", "list", "table", "image"]),
  text: z.string().max(5_000_000).optional(),
  pageNumber: z.number().int().positive().optional(),
  bbox: bboxSchema.optional(),
}).strict();
const structuredDocumentSchema = z.object({
  format: z.enum(["pdf", "docx", "pptx", "xlsx", "image"]),
  text: z.string().max(20_000_000),
  blocks: z.array(documentBlockSchema).max(1_000_000),
  degraded: z.array(degradationSchema).max(10_000),
}).strict();
const artifactSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("media"), path: z.string().min(1).max(32_768), mediaType: z.enum(["video", "audio"]), screenshotAuthorized: z.boolean() }).strict(),
  z.object({ kind: z.literal("timed-subtitles"), path: z.string().min(1).max(32_768), format: z.enum(["vtt", "srt"]), provenance: z.enum(["platform", "user"]) }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(20_000_000), path: z.string().min(1).max(32_768).optional(), provenance: z.enum(["platform-api", "web", "local", "original", "exported"]) }).strict(),
  z.object({ kind: z.literal("document"), path: z.string().min(1).max(32_768), format: z.enum(["pdf", "docx", "pptx", "xlsx", "image"]), provenance: z.enum(["original", "exported"]), structure: structuredDocumentSchema.optional() }).strict(),
]);
const sourceContextSchema = z.object({ mediaAcquisition: z.literal("metadata-only").optional(), media: z.array(z.object({ mediaKey: z.string().max(256), type: z.string().max(64), url: z.string().url().max(2_048).optional() }).strict()).max(100).optional() }).strict();
const acquiredSchema = z.object({ descriptor: sourceSchema, files: z.array(z.string().min(1).max(32_768)).max(128), text: z.string().min(1).max(20_000_000).optional(), artifacts: z.array(artifactSchema).max(256).optional(), sourceContext: sourceContextSchema.optional(), noteStrategy: z.enum(["original", "exported", "regenerate"]).optional(), notePath: z.string().min(1).max(32_768).optional() }).strict().superRefine((value, context) => {
  if (value.files.length === 0 && !value.text && !value.artifacts?.length) context.addIssue({ code: "custom", message: "Acquired source must contain an artifact" });
  for (const [index, artifact] of (value.artifacts ?? []).entries()) {
    if (artifact.kind === "document" && artifact.structure && artifact.structure.format !== artifact.format) {
      context.addIssue({ code: "custom", path: ["artifacts", index, "structure", "format"], message: "Structured document format does not match its artifact" });
    }
  }
});
const speakerSchema = z.string().regex(/^SPEAKER_\d{2,4}$/);
const wordSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  text: z.string().min(1).max(100_000),
  confidence: z.number().finite().min(0).max(1).optional(),
  speaker: speakerSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.endMs < value.startMs) context.addIssue({ code: "custom", path: ["endMs"], message: "Word time range is reversed" });
});
const transcriptSegmentSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  text: z.string().min(1).max(1_000_000),
  speaker: speakerSchema.optional(),
  words: z.array(wordSchema).max(100_000).optional(),
  alignment: z.enum(["native", "aligned", "estimated", "unavailable"]).optional(),
  language: z.string().min(1).max(64).optional(),
  confidence: z.number().finite().min(0).max(1).optional(),
}).strict().superRefine((value, context) => {
  if (value.endMs < value.startMs) context.addIssue({ code: "custom", path: ["endMs"], message: "Segment time range is reversed" });
  for (const [index, word] of (value.words ?? []).entries()) {
    if (word.startMs < value.startMs || word.endMs > value.endMs) context.addIssue({ code: "custom", path: ["words", index], message: "Word timing is outside its segment" });
  }
});
const transcriptSchema = z.array(transcriptSegmentSchema).max(1_000_000);
const evidenceSchema = z.object({
  evidenceId: z.string().regex(/^ev_[a-f0-9]{32}$/).optional(),
  timestampMs: z.number().int().nonnegative().optional(),
  endTimestampMs: z.number().int().nonnegative().optional(),
  speaker: speakerSchema.optional(),
  pageNumber: z.number().int().positive().optional(),
  blockId: z.string().min(1).max(1_024).optional(),
  framePath: z.string().min(1).max(32_768).optional(),
  sourceQuote: z.string().min(1).max(100_000).optional(),
}).strict().superRefine((value, context) => {
  if (Object.values(value).every((item) => item === undefined)) context.addIssue({ code: "custom", message: "Evidence reference is empty" });
  if (value.endTimestampMs !== undefined && (value.timestampMs === undefined || value.endTimestampMs < value.timestampMs)) context.addIssue({ code: "custom", path: ["endTimestampMs"], message: "Evidence time range is invalid" });
});
const frameSchema = z.array(z.object({ timestampMs: z.number().finite().nonnegative(), path: z.string().min(1).max(32_768), score: z.number().finite(), ocrText: z.string().max(1_000_000), reason: z.array(z.string().max(1_024)).max(128) }).strict()).max(10_000);
const evidenceLocatorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("media"), startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative().optional(), speaker: speakerSchema.optional(), frameId: z.string().min(1).max(1_024).optional() }).strict(),
  z.object({ type: z.literal("document"), pageNumber: z.number().int().positive().optional(), blockId: z.string().min(1).max(1_024), bbox: bboxSchema.optional() }).strict(),
  z.object({ type: z.literal("web"), canonicalUrl: z.string().url().max(8_192), selector: z.string().min(1).max(4_096).optional(), quoteHash: z.string().min(1).max(1_024) }).strict(),
  z.object({ type: z.literal("platform"), contentId: z.string().min(1).max(4_096), itemId: z.string().min(1).max(4_096).optional() }).strict(),
]);
const evidenceBundleSchema = z.object({
  sourceId: z.string().min(1).max(8_192),
  items: z.array(z.object({
    id: z.string().min(1).max(1_024), sourceId: z.string().min(1).max(8_192),
    kind: z.enum(["transcript-segment", "transcript-word", "subtitle", "document-heading", "document-paragraph", "document-table", "document-image", "frame", "ocr", "platform-text", "web-text"]),
    text: z.string().max(20_000_000).optional(), locator: evidenceLocatorSchema,
    confidence: z.number().finite().min(0).max(1).optional(),
    provenance: z.enum(["platform", "original", "extracted", "model-derived"]), contentHash: z.string().min(1).max(1_024),
  }).strict()).max(1_000_000),
  degraded: z.array(degradationSchema).max(10_000),
}).strict();
const cardSchema = z.object({ slug: z.string().min(1).max(256), title: z.string().min(1).max(4_096), summary: z.string().max(1_000_000), body: z.string().max(5_000_000), links: z.array(z.string().max(256)).max(10_000), provenance: z.enum(["extracted", "inferred", "ambiguous"]), evidence: z.array(evidenceSchema).max(100_000) }).strict();
const processingNoteSchema = z.object({ code: z.string().min(1).max(128).regex(/^[A-Z0-9_.-]+$/), message: z.string().min(1).max(8_192), severity: z.literal("warning") }).strict();
const summarySchema = z.object({ abstract: z.string().max(5_000_000), abstractEvidence: z.array(evidenceSchema).max(100_000), sections: z.array(z.object({ title: z.string().max(4_096), body: z.string().max(5_000_000), evidence: z.array(evidenceSchema).max(100_000) }).strict()).max(10_000), cards: z.array(cardSchema).max(10_000), processingNotes: z.array(processingNoteSchema).max(10_000).optional() }).strict();
const summaryPipelineResultSchema = z.object({ summary: summarySchema, evidence: evidenceBundleSchema, sourceText: z.string().max(20_000_000).optional() }).strict();
const receiptSchema = z.object({ sourceNote: z.string().min(1).max(32_768), cards: z.array(z.string().min(1).max(32_768)).max(10_000), retainedAttachments: z.array(z.string().min(1).max(32_768)).max(10_000), verified: z.boolean() }).strict();

export interface SummaryPipelineResult {
  summary: SummaryResult;
  evidence: EvidenceBundle;
  sourceText?: string;
}

export interface WorkerPipeline {
  acquire(input: { source: SourceDescriptor; sourceLocator: string; request: JobRecord["request"]; targetDir: string; signal: AbortSignal }): Promise<AcquiredSource>;
  transcribe(input: { acquired: AcquiredSource; targetDir: string; signal: AbortSignal }): Promise<{ transcript: TranscriptSegment[]; files: string[] }>;
  analyze(input: { acquired: AcquiredSource; request: JobRecord["request"]; targetDir: string; signal: AbortSignal }): Promise<{ frames: FrameEvidence[]; files: string[] }>;
  summarize(input: { source: SourceDescriptor; request: JobRecord["request"]; acquired: AcquiredSource; transcript: TranscriptSegment[]; frames: FrameEvidence[]; signal: AbortSignal }): Promise<SummaryResult | SummaryPipelineResult>;
  publish(input: { jobId: string; versionHash: string; source: SourceDescriptor; request: JobRecord["request"]; summary: SummaryResult; transcript: TranscriptSegment[]; signal: AbortSignal }): Promise<PublishReceipt>;
  cleanup(input: { jobId: string; retainedPaths: readonly string[]; publishingVerified: boolean; signal: AbortSignal }): Promise<void>;
}

export interface JobWorkerOptions { repository: JobRepository; snapshotRepository?: Pick<CollectionRepository, "putSnapshot">; cacheRoot: string; pipeline: WorkerPipeline; workerId: string; leaseMs?: number; retry?: { maxAttempts?: number; baseDelayMs?: number }; crashHook?: (phase: "afterMarkerRenameBeforeCommit" | "afterStageCommit", stage: string) => void | Promise<void> }

export function computePublishVersionHash(input: {
  requestVersion: string;
  source: SourceDescriptor;
  request: JobRecord["request"];
  transcript: TranscriptSegment[];
  frames: FrameEvidence[];
  summary: SummaryResult;
}): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`;
}

function adapterValue<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "An adapter returned invalid data", cause: result.error });
  return result.data;
}
function summaryPipelineValue(value: unknown): { summary: SummaryResult; evidence?: EvidenceBundle; sourceText?: string } {
  const summary = summarySchema.safeParse(value);
  if (summary.success) return { summary: summary.data };
  const staged = summaryPipelineResultSchema.safeParse(value);
  if (staged.success) return staged.data;
  throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "An adapter returned invalid data", cause: staged.error });
}
function cancelled(cause?: unknown): AppError { return new AppError({ code: "JOB_CANCELLED", retryable: false, publicMessage: "Job was cancelled", cause }); }
function cleanupPending(cause?: unknown): AppError { return new AppError({ code: "CLEANUP_PENDING", retryable: true, publicMessage: "Published output is complete; temporary-file cleanup remains pending", cause }); }
function appError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof DOMException && error.name === "AbortError") return cancelled(error);
  return new AppError({ code: "JOB_STAGE_FAILED", retryable: false, publicMessage: "A job stage failed", cause: error });
}
export interface Integrity { sha256: string; size: number; dev: number; ino: number }
interface CheckpointMetadata<T> { payload: T; integrity: Integrity; fileKinds: string[] }

export async function streamFileIntegrity(file: string, jobDir: string, signal: AbortSignal): Promise<Integrity> {
  if (signal.aborted) throw cancelled(signal.reason); const lexical = path.resolve(file); const resolved = await realpath(lexical); const before = await lstat(lexical); const relative = path.relative(jobDir, resolved);
  if (!before.isFile() || before.isSymbolicLink() || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Stage file is outside the private job directory" });
  const hash = createHash("sha256"); const stream = createReadStream(lexical, { highWaterMark: 1024 * 1024 }); const abort = () => stream.destroy(cancelled(signal.reason)); signal.addEventListener("abort", abort, { once: true });
  try { for await (const chunk of stream) { if (signal.aborted) throw cancelled(signal.reason); hash.update(chunk as Buffer); } }
  catch (cause) { if (cause instanceof AppError) throw cause; if (signal.aborted) throw cancelled(signal.reason ?? cause); throw cause; }
  finally { signal.removeEventListener("abort", abort); stream.destroy(); }
  const afterResolved = await realpath(lexical); const after = await lstat(lexical);
  if (!after.isFile() || after.isSymbolicLink() || afterResolved !== resolved || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) throw new AppError({ code: "ARTIFACT_IDENTITY_CHANGED", retryable: true, publicMessage: "Stage file changed during integrity verification" });
  return { sha256: hash.digest("hex"), size: after.size, dev: after.dev, ino: after.ino };
}

export class JobWorker {
  private readonly leaseMs: number; private readonly maxAttempts: number; private readonly baseDelayMs: number;
  constructor(private readonly options: JobWorkerOptions) {
    this.leaseMs = options.leaseMs ?? 60_000; this.maxAttempts = options.retry?.maxAttempts ?? 3; this.baseDelayMs = options.retry?.baseDelayMs ?? 1_000;
  }

  async runOnce(signal: AbortSignal): Promise<JobRecord | undefined> {
    if (signal.aborted) throw cancelled(signal.reason);
    const job = this.options.repository.claimNext({ workerId: this.options.workerId, leaseMs: this.leaseMs });
    if (!job) return undefined;
    const leaseController = new AbortController(); let leaseLost = false;
    const heartbeat = setInterval(() => {
      try { if (!this.options.repository.renewClaim(job.id, job.claimToken, this.leaseMs)) { leaseLost = true; leaseController.abort(); } }
      catch { leaseLost = true; leaseController.abort(); }
    }, Math.max(1, Math.floor(this.leaseMs / 3))); heartbeat.unref();
    const executionSignal = AbortSignal.any([signal, leaseController.signal]);
    try { return await this.execute(job, job.claimToken, executionSignal); }
    catch (error) {
      if (leaseLost) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost", cause: error });
      const safe = signal.aborted ? cancelled(signal.reason ?? error) : appError(error);
      const after = this.options.repository.get(job.id);
      if (after?.state === "completed" && after.cleanupStatus === "pending") {
        const delayMs = Math.min(60_000, this.baseDelayMs * 2 ** Math.min(after.cleanupAttempts, 10));
        this.options.repository.recordCleanupFailureOwned(job.id, job.claimToken, safe, delayMs); throw cleanupPending(safe);
      }
      const current = this.options.repository.get(job.id);
      if (current && current.state !== "completed" && current.state !== "failed" && current.state !== "cancelled") {
        if (safe.code === "JOB_CANCELLED") this.options.repository.cancelOwned(job.id, job.claimToken);
        else this.options.repository.recordFailureOwned(job.id, job.claimToken, safe, { maxAttempts: this.maxAttempts, delayMs: this.baseDelayMs * 2 ** current.attempts });
      }
      throw safe;
    } finally { clearInterval(heartbeat); this.options.repository.releaseClaim(job.id, job.claimToken); }
  }

  private async execute(claimed: JobRecord, claimToken: string, signal: AbortSignal): Promise<JobRecord> {
    const repository = this.options.repository; const id = claimed.id;
    if (claimed.state === "completed" && claimed.cleanupStatus === "pending") return this.executeCleanup(claimed, claimToken, signal);
    repository.assertOwnership(id, claimToken); const jobDir = await this.ensureJobDirectory(id); repository.assertOwnership(id, claimToken);
    if (!repository.getArtifact(id, "cache_dir")) repository.putArtifactOwned(id, claimToken, { kind: "cache_dir", path: jobDir, metadata: { retained: true } });
    let state = repository.get(id)!.state;
    const ranks: Record<JobState, number> = { queued: 0, acquiring: 1, transcribing: 2, analyzing: 3, summarizing: 4, publishing: 5, completed: 6, failed: 7, cancelled: 7 };
    let acquired = await this.loadCheckpoint(id, jobDir, "acquired", acquiredSchema, signal);
    if (ranks[state] >= 2 && !acquired) { state = repository.rewindOwned(id, claimToken, "acquiring").state; }
    if (state === "acquiring") {
      if (!acquired) { if (!claimed.sourceLocator) throw new AppError({ code: "LEGACY_SOURCE_LOCATOR_UNRECOVERABLE", retryable: false, publicMessage: "This pre-upgrade job cannot safely reacquire its source; create a new job with the original locator" }); repository.assertOwnership(id, claimToken); acquired = adapterValue(acquiredSchema, await this.options.pipeline.acquire({ source: adapterValue(sourceSchema, claimed.source), sourceLocator: claimed.sourceLocator, request: claimed.request, targetDir: jobDir, signal })); repository.assertOwnership(id, claimToken); if (acquired.descriptor.kind !== claimed.source.kind || acquired.descriptor.contentId !== claimed.source.contentId || JSON.stringify(acquired.descriptor.version) !== JSON.stringify(claimed.source.version)) throw new AppError({ code: "SOURCE_VERSION_CHANGED", retryable: false, publicMessage: "Source content changed after inspection; create a new job for the new version" }); }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "acquired", "acquiring", "transcribing", acquired, acquired.files, signal)).state;
    }
    if (!acquired) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Acquisition checkpoint is missing" });
    let transcriptPayload = await this.loadCheckpoint(id, jobDir, "transcript", z.object({ transcript: transcriptSchema }).strict(), signal);
    if (ranks[state] >= 3 && !transcriptPayload) { state = repository.rewindOwned(id, claimToken, "transcribing").state; }
    let transcript = transcriptPayload?.transcript;
    if (state === "transcribing") {
      let files: string[] = [];
      if (!transcript) { repository.assertOwnership(id, claimToken); const output = await this.options.pipeline.transcribe({ acquired, targetDir: jobDir, signal }); repository.assertOwnership(id, claimToken); if (Array.isArray(output)) transcript = adapterValue(transcriptSchema, output); else { transcript = adapterValue(transcriptSchema, output.transcript); files = output.files; } }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "transcript", "transcribing", "analyzing", { transcript }, files, signal)).state;
    }
    if (!transcript) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Transcript checkpoint is missing" });
    let framePayload = await this.loadCheckpoint(id, jobDir, "frames", z.object({ frames: frameSchema }).strict(), signal);
    if (ranks[state] >= 4 && !framePayload) { state = repository.rewindOwned(id, claimToken, "analyzing").state; }
    let frames = framePayload?.frames;
    if (state === "analyzing") {
      let files: string[] = [];
      if (!frames) { repository.assertOwnership(id, claimToken); const output = await this.options.pipeline.analyze({ acquired, request: claimed.request, targetDir: jobDir, signal }); repository.assertOwnership(id, claimToken); if (Array.isArray(output)) frames = adapterValue(frameSchema, output); else { frames = adapterValue(frameSchema, output.frames); files = output.files; } }
      files = [...new Set([...files, ...frames.map((frame) => frame.path)])];
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "frames", "analyzing", "summarizing", { frames }, files, signal)).state;
    }
    if (!frames) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Analysis checkpoint is missing" });
    let summaryPayload = await this.loadCheckpoint(id, jobDir, "summary", z.object({ summary: summarySchema }).strict(), signal);
    if (ranks[state] >= 5 && !summaryPayload) { state = repository.rewindOwned(id, claimToken, "summarizing").state; }
    let summary = summaryPayload?.summary;
    if (state === "summarizing") {
      if (!summary) {
        repository.assertOwnership(id, claimToken);
        const result = summaryPipelineValue(await this.options.pipeline.summarize({ source: claimed.source, request: claimed.request, acquired, transcript, frames, signal }));
        repository.assertOwnership(id, claimToken);
        summary = result.summary;
        if (result.evidence && this.options.snapshotRepository) {
          this.persistSourceSnapshot({ job: claimed, transcript, frames, summary, evidence: result.evidence, sourceText: result.sourceText });
          repository.assertOwnership(id, claimToken);
        }
      }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "summary", "summarizing", "publishing", { summary }, [], signal)).state;
    }
    if (!summary) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Summary checkpoint is missing" });
    let receipt = (await this.loadCheckpoint(id, jobDir, "publish_receipt", z.object({ receipt: receiptSchema }).strict(), signal))?.receipt;
    if (state === "publishing") {
      const versionHash = computePublishVersionHash({ requestVersion: claimed.versionHash, source: claimed.source, request: claimed.request, transcript, frames, summary });
      if (!receipt) { repository.assertOwnership(id, claimToken); receipt = adapterValue(receiptSchema, await this.options.pipeline.publish({ jobId: id, versionHash, source: claimed.source, request: claimed.request, summary, transcript, signal })); repository.assertOwnership(id, claimToken); }
      if (!receipt.verified) throw new AppError({ code: "PUBLISH_UNVERIFIED", retryable: false, publicMessage: "Published output could not be verified" });
      if (!repository.getArtifact(id, "publish_receipt")) await this.commitCheckpointArtifacts(id, claimToken, jobDir, "publish_receipt", { receipt }, [], signal);
      const completed = repository.completePublishingOwned(id, claimToken, receipt.retainedAttachments); return this.executeCleanup(completed, claimToken, signal);
    }
    throw new AppError({ code: "JOB_STATE_INVALID", retryable: false, publicMessage: "Job state cannot be executed" });
  }

  private async executeCleanup(job: JobRecord, claimToken: string, signal: AbortSignal): Promise<JobRecord> {
    this.options.repository.assertOwnership(job.id, claimToken); this.abort(signal);
    await this.options.pipeline.cleanup({ jobId: job.id, retainedPaths: job.cleanupRetained, publishingVerified: true, signal });
    this.options.repository.assertOwnership(job.id, claimToken); this.abort(signal); return this.options.repository.markCleanupDoneOwned(job.id, claimToken);
  }

  private abort(signal: AbortSignal): void { if (signal.aborted) throw cancelled(signal.reason); }
  private persistSourceSnapshot(input: {
    job: JobRecord;
    transcript: TranscriptSegment[];
    frames: FrameEvidence[];
    summary: SummaryResult;
    evidence: EvidenceBundle;
    sourceText?: string;
  }): void {
    const repository = this.options.snapshotRepository;
    if (!repository) return;
    const evidence: EvidenceBundle = {
      sourceId: input.evidence.sourceId,
      items: input.evidence.items.map(({ retainedAssetPath: _retainedAssetPath, ...item }) => item),
      degraded: input.evidence.degraded.map((item) => ({ ...item })),
    };
    const frames = input.frames.map(({ path: _path, ...frame }) => frame);
    const processingNotes = input.summary.processingNotes
      ?? evidence.degraded.map((item) => ({ ...item, severity: "warning" as const }));
    const material = {
      sourceJobId: input.job.id,
      source: input.job.source,
      versionHash: input.job.versionHash,
      transcript: input.transcript,
      frames,
      evidence,
      ...(input.sourceText !== undefined ? { sourceText: input.sourceText } : {}),
      processingNotes,
    };
    const hash = `sha256:${createHash("sha256").update(JSON.stringify(material)).digest("hex")}`;
    repository.putSnapshot({ ...material, hash, capturedAt: new Date().toISOString() });
  }
  private async commitCheckpoint(jobId: string, claimToken: string, jobDir: string, kind: string, expectedState: JobState, nextState: JobState, payload: unknown, files: readonly string[], signal: AbortSignal): Promise<JobRecord> {
    const prepared = await this.prepareCheckpointArtifacts(jobId, claimToken, jobDir, kind, payload, files, signal);
    const result = this.options.repository.commitStageOwned({ jobId, claimToken, expectedState, nextState, artifacts: prepared.artifacts, deleteKinds: prepared.candidateKinds }); await this.options.crashHook?.("afterStageCommit", kind); return result;
  }
  private async commitCheckpointArtifacts(jobId: string, claimToken: string, jobDir: string, kind: string, payload: unknown, files: readonly string[], signal: AbortSignal): Promise<void> {
    const prepared = await this.prepareCheckpointArtifacts(jobId, claimToken, jobDir, kind, payload, files, signal); this.options.repository.commitArtifactsOwned(jobId, claimToken, prepared.artifacts, prepared.candidateKinds);
  }
  private async prepareCheckpointArtifacts(jobId: string, claimToken: string, jobDir: string, kind: string, payload: unknown, files: readonly string[], signal: AbortSignal): Promise<{ artifacts: OwnedArtifactInput[]; candidateKinds: string[] }> {
    const nonce = randomUUID(); this.options.repository.assertOwnership(jobId, claimToken); const marker = path.join(jobDir, `.checkpoint-${kind}-${claimToken}-${nonce}.json`); const temporary = path.join(jobDir, `.checkpoint-${kind}.tmp-${nonce}`); const bytes = JSON.stringify(payload); const temporaryKind = `checkpoint_temp_candidate_${kind}_${nonce}`; const markerKind = `checkpoint_marker_candidate_${kind}_${nonce}`; const candidateKinds = [temporaryKind, markerKind];
    this.options.repository.commitArtifactsOwned(jobId, claimToken, [
      { kind: temporaryKind, path: temporary, metadata: { retained: false, candidate: "temporary" } },
      { kind: markerKind, path: marker, metadata: { retained: false, candidate: "marker" } },
    ]);
    const handle = await open(temporary, "wx", 0o600); try { await handle.writeFile(bytes, "utf8"); await handle.sync(); } finally { await handle.close(); }
    this.options.repository.assertOwnership(jobId, claimToken); await rename(temporary, marker); await this.options.crashHook?.("afterMarkerRenameBeforeCommit", kind); this.options.repository.assertOwnership(jobId, claimToken);
    const fileArtifacts: OwnedArtifactInput[] = []; const fileKinds: string[] = [];
    for (let index = 0; index < files.length; index += 1) { const fileKind = `${kind}_file_${index}`; fileKinds.push(fileKind); const verified = await this.integrity(files[index]!, jobDir, signal); fileArtifacts.push({ kind: fileKind, path: path.resolve(files[index]!), metadata: { integrity: verified, retained: false } }); }
    const markerIntegrity = await this.integrity(marker, jobDir, signal); return { artifacts: [...fileArtifacts, { kind, path: marker, metadata: { payload, integrity: markerIntegrity, fileKinds, retained: false } }], candidateKinds };
  }
  private async loadCheckpoint<T>(jobId: string, jobDir: string, kind: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T | undefined> {
    const artifact = this.options.repository.getArtifact(jobId, kind); if (!artifact) return undefined;
    try {
      const metadata = artifact.metadata as CheckpointMetadata<unknown>; const actual = await this.integrity(artifact.path, jobDir, signal);
      if (JSON.stringify(actual) !== JSON.stringify(metadata.integrity)) return undefined;
      if (actual.size > 64 * 1024 * 1024) return undefined;
      const disk = JSON.parse(await readFile(artifact.path, "utf8")); if (JSON.stringify(disk) !== JSON.stringify(metadata.payload)) return undefined;
      for (const fileKind of metadata.fileKinds ?? []) { const file = this.options.repository.getArtifact(jobId, fileKind); if (!file) return undefined; const integrity = (file.metadata as { integrity?: Integrity }).integrity; if (!integrity || JSON.stringify(await this.integrity(file.path, jobDir, signal)) !== JSON.stringify(integrity)) return undefined; }
      return adapterValue(schema, metadata.payload);
    } catch (error) {
      if (signal.aborted || (error instanceof AppError && error.code === "JOB_CANCELLED")) throw error;
      return undefined;
    }
  }
  private async integrity(file: string, jobDir: string, signal: AbortSignal): Promise<Integrity> { return streamFileIntegrity(file, jobDir, signal); }
  private async ensureJobDirectory(jobId: string): Promise<string> {
    const root = path.resolve(this.options.cacheRoot); const rootReal = await realpath(root); const rootStats = await lstat(root);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink() || rootReal !== root) throw new AppError({ code: "CACHE_ROOT_UNSAFE", retryable: false, publicMessage: "Cache root must be a real directory" });
    const target = path.join(root, jobId); await mkdir(target, { recursive: false, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const targetReal = await realpath(target); const relative = path.relative(rootReal, targetReal); const stats = await lstat(target);
    if (!stats.isDirectory() || stats.isSymbolicLink() || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "CACHE_PATH_UNSAFE", retryable: false, publicMessage: "Job cache directory is unsafe" });
    return targetReal;
  }
}

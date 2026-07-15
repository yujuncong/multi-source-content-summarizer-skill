import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { AcquiredSource, FrameEvidence, JobState, PublishReceipt, SourceDescriptor, SummaryResult, TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { JobRecord, JobRepository, OwnedArtifactInput } from "./repository.js";

const sourceSchema = z.object({
  kind: z.enum(["baidu", "bilibili", "x", "web"]), contentId: z.string().min(1).max(4_096), title: z.string().min(1).max(16_384),
  author: z.string().max(4_096).optional(), canonicalUrl: z.string().url().max(8_192).optional(), publishedAt: z.string().max(128).optional(),
  canProcess: z.boolean(), reason: z.string().max(8_192).optional(), media: z.enum(["video", "audio", "text", "mixed"]),
  version: z.object({ hash: z.string().max(512).optional(), etag: z.string().max(512).optional(), modifiedAt: z.string().max(128).optional(), sizeBytes: z.number().int().nonnegative().optional(), id: z.string().max(512).optional() }).strict().optional(),
}).strict();
const acquiredSchema = z.object({ descriptor: sourceSchema, files: z.array(z.string().min(1).max(32_768)).max(128), text: z.string().min(1).max(20_000_000).optional() }).strict().superRefine((value, context) => { if (value.files.length === 0 && !value.text) context.addIssue({ code: "custom", message: "Acquired source must contain a file or text" }); });
const transcriptSchema = z.array(z.object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative(), text: z.string().min(1).max(1_000_000), speaker: z.string().max(1_024).optional() }).strict()).max(1_000_000);
const evidenceSchema = z.object({ timestampMs: z.number().finite().nonnegative().optional(), framePath: z.string().max(32_768).optional(), sourceQuote: z.string().max(100_000).optional() }).strict();
const frameSchema = z.array(z.object({ timestampMs: z.number().finite().nonnegative(), path: z.string().min(1).max(32_768), score: z.number().finite(), ocrText: z.string().max(1_000_000), reason: z.array(z.string().max(1_024)).max(128) }).strict()).max(10_000);
const cardSchema = z.object({ slug: z.string().min(1).max(256), title: z.string().min(1).max(4_096), summary: z.string().max(1_000_000), body: z.string().max(5_000_000), links: z.array(z.string().max(256)).max(10_000), provenance: z.enum(["extracted", "inferred", "ambiguous"]), evidence: z.array(evidenceSchema).max(100_000) }).strict();
const summarySchema = z.object({ abstract: z.string().max(5_000_000), abstractEvidence: z.array(evidenceSchema).max(100_000), sections: z.array(z.object({ title: z.string().max(4_096), body: z.string().max(5_000_000), evidence: z.array(evidenceSchema).max(100_000) }).strict()).max(10_000), cards: z.array(cardSchema).max(10_000) }).strict();
const receiptSchema = z.object({ sourceNote: z.string().min(1).max(32_768), cards: z.array(z.string().min(1).max(32_768)).max(10_000), retainedAttachments: z.array(z.string().min(1).max(32_768)).max(10_000), verified: z.boolean() }).strict();

export interface WorkerPipeline {
  acquire(input: { source: SourceDescriptor; targetDir: string; signal: AbortSignal }): Promise<AcquiredSource>;
  transcribe(input: { acquired: AcquiredSource; targetDir: string; signal: AbortSignal }): Promise<{ transcript: TranscriptSegment[]; files: string[] }>;
  analyze(input: { acquired: AcquiredSource; targetDir: string; signal: AbortSignal }): Promise<{ frames: FrameEvidence[]; files: string[] }>;
  summarize(input: { source: SourceDescriptor; request: JobRecord["request"]; acquired: AcquiredSource; transcript: TranscriptSegment[]; frames: FrameEvidence[]; signal: AbortSignal }): Promise<SummaryResult>;
  publish(input: { jobId: string; versionHash: string; source: SourceDescriptor; request: JobRecord["request"]; summary: SummaryResult; transcript: TranscriptSegment[]; signal: AbortSignal }): Promise<PublishReceipt>;
  cleanup(input: { jobId: string; retainedPaths: readonly string[]; publishingVerified: boolean; signal: AbortSignal }): Promise<void>;
}

export interface JobWorkerOptions { repository: JobRepository; cacheRoot: string; pipeline: WorkerPipeline; workerId: string; leaseMs?: number; retry?: { maxAttempts?: number; baseDelayMs?: number }; crashHook?: (phase: "afterMarkerRename" | "afterStageCommit", stage: string) => void | Promise<void> }

function adapterValue<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "An adapter returned invalid data", cause: result.error });
  return result.data;
}
function cancelled(cause?: unknown): AppError { return new AppError({ code: "JOB_CANCELLED", retryable: false, publicMessage: "Job was cancelled", cause }); }
function appError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof DOMException && error.name === "AbortError") return cancelled(error);
  return new AppError({ code: "JOB_STAGE_FAILED", retryable: false, publicMessage: "A job stage failed", cause: error });
}
interface Integrity { sha256: string; size: number; dev: number; ino: number }
interface CheckpointMetadata<T> { payload: T; integrity: Integrity; fileKinds: string[] }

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
      const current = this.options.repository.get(job.id);
      if (current && current.state !== "completed" && current.state !== "failed" && current.state !== "cancelled") {
        if (safe.code === "JOB_CANCELLED") this.options.repository.cancelOwned(job.id, job.claimToken);
        else this.options.repository.recordFailureOwned(job.id, job.claimToken, safe, { maxAttempts: this.maxAttempts, delayMs: this.baseDelayMs * 2 ** current.attempts });
      }
      throw safe;
    } finally { clearInterval(heartbeat); this.options.repository.releaseClaim(job.id, job.claimToken); }
  }

  private async execute(claimed: JobRecord, claimToken: string, signal: AbortSignal): Promise<JobRecord> {
    const repository = this.options.repository; const id = claimed.id; repository.assertOwnership(id, claimToken); const jobDir = await this.ensureJobDirectory(id); repository.assertOwnership(id, claimToken);
    if (!repository.getArtifact(id, "cache_dir")) repository.putArtifactOwned(id, claimToken, { kind: "cache_dir", path: jobDir, metadata: { retained: true } });
    let state = repository.get(id)!.state;
    const ranks: Record<JobState, number> = { queued: 0, acquiring: 1, transcribing: 2, analyzing: 3, summarizing: 4, publishing: 5, completed: 6, failed: 7, cancelled: 7 };
    let acquired = await this.loadCheckpoint(id, jobDir, "acquired", acquiredSchema);
    if (ranks[state] >= 2 && !acquired) { state = repository.rewindOwned(id, claimToken, "acquiring", ["acquired", "transcript", "frames", "summary", "publish_receipt"]).state; }
    if (state === "acquiring") {
      if (!acquired) { repository.assertOwnership(id, claimToken); acquired = adapterValue(acquiredSchema, await this.options.pipeline.acquire({ source: adapterValue(sourceSchema, claimed.source), targetDir: jobDir, signal })); repository.assertOwnership(id, claimToken); if (acquired.descriptor.kind !== claimed.source.kind || acquired.descriptor.contentId !== claimed.source.contentId || JSON.stringify(acquired.descriptor.version) !== JSON.stringify(claimed.source.version)) throw new AppError({ code: "SOURCE_VERSION_CHANGED", retryable: false, publicMessage: "Source content changed after inspection; create a new job for the new version" }); }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "acquired", "acquiring", "transcribing", acquired, acquired.files)).state;
    }
    if (!acquired) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Acquisition checkpoint is missing" });
    let transcriptPayload = await this.loadCheckpoint(id, jobDir, "transcript", z.object({ transcript: transcriptSchema }).strict());
    if (ranks[state] >= 3 && !transcriptPayload) { state = repository.rewindOwned(id, claimToken, "transcribing", ["transcript", "frames", "summary", "publish_receipt"]).state; }
    let transcript = transcriptPayload?.transcript;
    if (state === "transcribing") {
      let files: string[] = [];
      if (!transcript) { repository.assertOwnership(id, claimToken); const output = await this.options.pipeline.transcribe({ acquired, targetDir: jobDir, signal }); repository.assertOwnership(id, claimToken); if (Array.isArray(output)) transcript = adapterValue(transcriptSchema, output); else { transcript = adapterValue(transcriptSchema, output.transcript); files = output.files; } }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "transcript", "transcribing", "analyzing", { transcript }, files)).state;
    }
    if (!transcript) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Transcript checkpoint is missing" });
    let framePayload = await this.loadCheckpoint(id, jobDir, "frames", z.object({ frames: frameSchema }).strict());
    if (ranks[state] >= 4 && !framePayload) { state = repository.rewindOwned(id, claimToken, "analyzing", ["frames", "summary", "publish_receipt"]).state; }
    let frames = framePayload?.frames;
    if (state === "analyzing") {
      let files: string[] = [];
      if (!frames) { repository.assertOwnership(id, claimToken); const output = await this.options.pipeline.analyze({ acquired, targetDir: jobDir, signal }); repository.assertOwnership(id, claimToken); if (Array.isArray(output)) frames = adapterValue(frameSchema, output); else { frames = adapterValue(frameSchema, output.frames); files = output.files; } }
      files = [...new Set([...files, ...frames.map((frame) => frame.path)])];
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "frames", "analyzing", "summarizing", { frames }, files)).state;
    }
    if (!frames) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Analysis checkpoint is missing" });
    let summaryPayload = await this.loadCheckpoint(id, jobDir, "summary", z.object({ summary: summarySchema }).strict());
    if (ranks[state] >= 5 && !summaryPayload) { state = repository.rewindOwned(id, claimToken, "summarizing", ["summary", "publish_receipt"]).state; }
    let summary = summaryPayload?.summary;
    if (state === "summarizing") {
      if (!summary) { repository.assertOwnership(id, claimToken); summary = adapterValue(summarySchema, await this.options.pipeline.summarize({ source: claimed.source, request: claimed.request, acquired, transcript, frames, signal })); repository.assertOwnership(id, claimToken); }
      this.abort(signal); state = (await this.commitCheckpoint(id, claimToken, jobDir, "summary", "summarizing", "publishing", { summary }, [])).state;
    }
    if (!summary) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Summary checkpoint is missing" });
    let receipt = (await this.loadCheckpoint(id, jobDir, "publish_receipt", z.object({ receipt: receiptSchema }).strict()))?.receipt;
    if (state === "publishing") {
      const versionHash = `sha256:${createHash("sha256").update(JSON.stringify({ requestVersion: claimed.versionHash, source: claimed.source, request: claimed.request, transcript, frames, summary })).digest("hex")}`;
      if (!receipt) { repository.assertOwnership(id, claimToken); receipt = adapterValue(receiptSchema, await this.options.pipeline.publish({ jobId: id, versionHash, source: claimed.source, request: claimed.request, summary, transcript, signal })); repository.assertOwnership(id, claimToken); }
      if (!receipt.verified) throw new AppError({ code: "PUBLISH_UNVERIFIED", retryable: false, publicMessage: "Published output could not be verified" });
      if (!repository.getArtifact(id, "publish_receipt")) await this.commitCheckpointArtifacts(id, claimToken, jobDir, "publish_receipt", { receipt }, []);
      repository.markPublishingVerified(id, claimToken); this.abort(signal); repository.assertOwnership(id, claimToken);
      await this.options.pipeline.cleanup({ jobId: id, retainedPaths: receipt.retainedAttachments, publishingVerified: true, signal });
      repository.assertOwnership(id, claimToken); this.abort(signal); return repository.transitionOwned(id, claimToken, "completed");
    }
    throw new AppError({ code: "JOB_STATE_INVALID", retryable: false, publicMessage: "Job state cannot be executed" });
  }

  private abort(signal: AbortSignal): void { if (signal.aborted) throw cancelled(signal.reason); }
  private async commitCheckpoint(jobId: string, claimToken: string, jobDir: string, kind: string, expectedState: JobState, nextState: JobState, payload: unknown, files: readonly string[]): Promise<JobRecord> {
    const artifacts = await this.prepareCheckpointArtifacts(jobId, claimToken, jobDir, kind, payload, files);
    const result = this.options.repository.commitStageOwned({ jobId, claimToken, expectedState, nextState, artifacts, deleteKinds: [`checkpoint_temp_${kind}`] }); await this.options.crashHook?.("afterStageCommit", kind); return result;
  }
  private async commitCheckpointArtifacts(jobId: string, claimToken: string, jobDir: string, kind: string, payload: unknown, files: readonly string[]): Promise<void> {
    const artifacts = await this.prepareCheckpointArtifacts(jobId, claimToken, jobDir, kind, payload, files); this.options.repository.commitArtifactsOwned(jobId, claimToken, artifacts, [`checkpoint_temp_${kind}`]);
  }
  private async prepareCheckpointArtifacts(jobId: string, claimToken: string, jobDir: string, kind: string, payload: unknown, files: readonly string[]): Promise<OwnedArtifactInput[]> {
    this.options.repository.assertOwnership(jobId, claimToken); const marker = path.join(jobDir, `.checkpoint-${kind}-${claimToken}.json`); const temporary = path.join(jobDir, `.checkpoint-${kind}.tmp-${randomUUID()}`); const bytes = JSON.stringify(payload);
    this.options.repository.putArtifactOwned(jobId, claimToken, { kind: `checkpoint_temp_${kind}`, path: temporary, metadata: { retained: false } });
    const handle = await open(temporary, "wx", 0o600); try { await handle.writeFile(bytes, "utf8"); await handle.sync(); } finally { await handle.close(); }
    this.options.repository.assertOwnership(jobId, claimToken); await rename(temporary, marker); this.options.repository.assertOwnership(jobId, claimToken); this.options.repository.putArtifactOwned(jobId, claimToken, { kind: `checkpoint_temp_${kind}`, path: marker, metadata: { retained: false } }); await this.options.crashHook?.("afterMarkerRename", kind);
    const fileArtifacts: OwnedArtifactInput[] = []; const fileKinds: string[] = [];
    for (let index = 0; index < files.length; index += 1) { const fileKind = `${kind}_file_${index}`; fileKinds.push(fileKind); const verified = await this.integrity(files[index]!, jobDir); fileArtifacts.push({ kind: fileKind, path: path.resolve(files[index]!), metadata: { integrity: verified, retained: false } }); }
    const markerIntegrity = await this.integrity(marker, jobDir); return [...fileArtifacts, { kind, path: marker, metadata: { payload, integrity: markerIntegrity, fileKinds, retained: false } }];
  }
  private async loadCheckpoint<T>(jobId: string, jobDir: string, kind: string, schema: z.ZodType<T>): Promise<T | undefined> {
    const artifact = this.options.repository.getArtifact(jobId, kind); if (!artifact) return undefined;
    try {
      const metadata = artifact.metadata as CheckpointMetadata<unknown>; const actual = await this.integrity(artifact.path, jobDir);
      if (JSON.stringify(actual) !== JSON.stringify(metadata.integrity)) return undefined;
      const disk = JSON.parse(await readFile(artifact.path, "utf8")); if (JSON.stringify(disk) !== JSON.stringify(metadata.payload)) return undefined;
      for (const fileKind of metadata.fileKinds ?? []) { const file = this.options.repository.getArtifact(jobId, fileKind); if (!file) return undefined; const integrity = (file.metadata as { integrity?: Integrity }).integrity; if (!integrity || JSON.stringify(await this.integrity(file.path, jobDir)) !== JSON.stringify(integrity)) return undefined; }
      return adapterValue(schema, metadata.payload);
    } catch { return undefined; }
  }
  private async integrity(file: string, jobDir: string): Promise<Integrity> {
    const lexical = path.resolve(file); const resolved = await realpath(lexical); const stats = await lstat(lexical); const relative = path.relative(jobDir, resolved);
    if (!stats.isFile() || stats.isSymbolicLink() || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Stage file is outside the private job directory" });
    const data = await readFile(lexical); return { sha256: createHash("sha256").update(data).digest("hex"), size: stats.size, dev: stats.dev, ino: stats.ino };
  }
  private async ensureJobDirectory(jobId: string): Promise<string> {
    const root = path.resolve(this.options.cacheRoot); const rootReal = await realpath(root); const rootStats = await lstat(root);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink() || rootReal !== root) throw new AppError({ code: "CACHE_ROOT_UNSAFE", retryable: false, publicMessage: "Cache root must be a real directory" });
    const target = path.join(root, jobId); await mkdir(target, { recursive: false, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const targetReal = await realpath(target); const relative = path.relative(rootReal, targetReal); const stats = await lstat(target);
    if (!stats.isDirectory() || stats.isSymbolicLink() || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "CACHE_PATH_UNSAFE", retryable: false, publicMessage: "Job cache directory is unsafe" });
    return targetReal;
  }
}

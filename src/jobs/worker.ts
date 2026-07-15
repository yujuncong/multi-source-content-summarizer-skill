import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { AcquiredSource, FrameEvidence, JobState, PublishReceipt, SourceDescriptor, SummaryResult, TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { JobRecord, JobRepository } from "./repository.js";

const sourceSchema = z.object({
  kind: z.enum(["baidu", "bilibili", "x", "web"]), contentId: z.string().min(1).max(4_096), title: z.string().min(1).max(16_384),
  author: z.string().max(4_096).optional(), canonicalUrl: z.string().url().max(8_192).optional(), publishedAt: z.string().max(128).optional(),
  canProcess: z.boolean(), reason: z.string().max(8_192).optional(), media: z.enum(["video", "audio", "text", "mixed"]),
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
  transcribe(input: { acquired: AcquiredSource; targetDir: string; signal: AbortSignal }): Promise<TranscriptSegment[]>;
  analyze(input: { acquired: AcquiredSource; targetDir: string; signal: AbortSignal }): Promise<FrameEvidence[]>;
  summarize(input: { source: SourceDescriptor; acquired: AcquiredSource; transcript: TranscriptSegment[]; frames: FrameEvidence[]; signal: AbortSignal }): Promise<SummaryResult>;
  publish(input: { jobId: string; versionHash: string; source: SourceDescriptor; summary: SummaryResult; transcript: TranscriptSegment[]; signal: AbortSignal }): Promise<PublishReceipt>;
  cleanup(input: { jobId: string; retainedPaths: readonly string[]; publishingVerified: boolean; signal: AbortSignal }): Promise<void>;
}

export interface JobWorkerOptions { repository: JobRepository; cacheRoot: string; pipeline: WorkerPipeline; workerId: string; leaseMs?: number; retry?: { maxAttempts?: number; baseDelayMs?: number } }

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
function metadata<T>(repository: JobRepository, id: string, kind: string, schema: z.ZodType<T>): T | undefined {
  const artifact = repository.getArtifact(id, kind); return artifact ? adapterValue(schema, artifact.metadata) : undefined;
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
      try { if (!this.options.repository.renewClaim(job.id, this.options.workerId, this.leaseMs)) { leaseLost = true; leaseController.abort(); } }
      catch { leaseLost = true; leaseController.abort(); }
    }, Math.max(1, Math.floor(this.leaseMs / 3))); heartbeat.unref();
    const executionSignal = AbortSignal.any([signal, leaseController.signal]);
    try { return await this.execute(job, executionSignal); }
    catch (error) {
      if (leaseLost) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost", cause: error });
      const safe = signal.aborted ? cancelled(signal.reason ?? error) : appError(error);
      const current = this.options.repository.get(job.id);
      if (current && current.state !== "completed" && current.state !== "failed" && current.state !== "cancelled") {
        if (safe.code === "JOB_CANCELLED") this.options.repository.cancel(job.id);
        else this.options.repository.recordFailure(job.id, safe, { maxAttempts: this.maxAttempts, delayMs: this.baseDelayMs * 2 ** current.attempts });
      }
      throw safe;
    } finally { clearInterval(heartbeat); this.options.repository.releaseClaim(job.id, this.options.workerId); }
  }

  private async execute(claimed: JobRecord, signal: AbortSignal): Promise<JobRecord> {
    const repository = this.options.repository; const id = claimed.id; const jobDir = await this.ensureJobDirectory(id);
    if (!repository.getArtifact(id, "cache_dir")) repository.putArtifact(id, "cache_dir", jobDir, {});
    let state = repository.get(id)!.state;

    let acquired = metadata(repository, id, "acquired", acquiredSchema);
    if (state === "acquiring") {
      if (!acquired) acquired = adapterValue(acquiredSchema, await this.options.pipeline.acquire({ source: adapterValue(sourceSchema, claimed.source), targetDir: jobDir, signal }));
      await this.registerSourceFiles(id, jobDir, acquired.files);
      await this.persistCheckpoint(id, jobDir, "acquired", acquired);
      this.abort(signal); state = repository.transition(id, "transcribing").state;
    }
    if (!acquired) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Acquisition checkpoint is missing" });
    await this.registerSourceFiles(id, jobDir, acquired.files);

    let transcript = metadata(repository, id, "transcript", z.object({ transcript: transcriptSchema }).strict())?.transcript;
    if (state === "transcribing") {
      if (!transcript) transcript = adapterValue(transcriptSchema, await this.options.pipeline.transcribe({ acquired, targetDir: jobDir, signal }));
      await this.persistCheckpoint(id, jobDir, "transcript", { transcript });
      this.abort(signal); state = repository.transition(id, "analyzing").state;
    }
    if (!transcript) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Transcript checkpoint is missing" });

    let frames = metadata(repository, id, "frames", z.object({ frames: frameSchema }).strict())?.frames;
    if (state === "analyzing") {
      if (!frames) frames = adapterValue(frameSchema, await this.options.pipeline.analyze({ acquired, targetDir: jobDir, signal }));
      await this.persistCheckpoint(id, jobDir, "frames", { frames });
      this.abort(signal); state = repository.transition(id, "summarizing").state;
    }
    if (!frames) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Analysis checkpoint is missing" });

    let summary = metadata(repository, id, "summary", z.object({ summary: summarySchema }).strict())?.summary;
    if (state === "summarizing") {
      if (!summary) summary = adapterValue(summarySchema, await this.options.pipeline.summarize({ source: claimed.source, acquired, transcript, frames, signal }));
      await this.persistCheckpoint(id, jobDir, "summary", { summary });
      this.abort(signal); state = repository.transition(id, "publishing").state;
    }
    if (!summary) throw new AppError({ code: "CHECKPOINT_MISSING", retryable: false, publicMessage: "Summary checkpoint is missing" });

    let receipt = metadata(repository, id, "publish_receipt", z.object({ receipt: receiptSchema }).strict())?.receipt;
    if (state === "publishing") {
      const versionHash = `sha256:${createHash("sha256").update(JSON.stringify({ source: claimed.source, summary })).digest("hex")}`;
      if (!receipt) receipt = adapterValue(receiptSchema, await this.options.pipeline.publish({ jobId: id, versionHash, source: claimed.source, summary, transcript, signal }));
      if (!receipt.verified) throw new AppError({ code: "PUBLISH_UNVERIFIED", retryable: false, publicMessage: "Published output could not be verified" });
      await this.persistCheckpoint(id, jobDir, "publish_receipt", { receipt });
      repository.markPublishingVerified(id); this.abort(signal);
      await this.options.pipeline.cleanup({ jobId: id, retainedPaths: receipt.retainedAttachments, publishingVerified: true, signal });
      this.abort(signal); return repository.transition(id, "completed");
    }
    throw new AppError({ code: "JOB_STATE_INVALID", retryable: false, publicMessage: "Job state cannot be executed" });
  }

  private abort(signal: AbortSignal): void { if (signal.aborted) throw cancelled(signal.reason); }
  private async persistCheckpoint(jobId: string, jobDir: string, kind: string, value: unknown): Promise<void> {
    if (this.options.repository.getArtifact(jobId, kind)) return;
    const marker = path.join(jobDir, `.checkpoint-${kind}.json`); this.options.repository.putArtifact(jobId, kind, marker, value);
    await writeFile(marker, "{}", { encoding: "utf8", flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  }
  private async registerSourceFiles(jobId: string, jobDir: string, files: readonly string[]): Promise<void> {
    for (let index = 0; index < files.length; index += 1) {
      const lexical = path.resolve(files[index]!); const resolved = await realpath(lexical).catch((cause) => { throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Acquired file is missing or unsafe", cause }); });
      const stats = await lstat(lexical); const relative = path.relative(jobDir, resolved);
      if (!stats.isFile() || stats.isSymbolicLink() || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Acquired file is outside the private job directory" });
      this.options.repository.putArtifact(jobId, `source_file_${index}`, resolved, {});
    }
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

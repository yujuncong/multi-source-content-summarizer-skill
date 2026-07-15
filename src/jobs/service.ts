import { z } from "zod";

import type { JobState, SourceConnector, SourceDescriptor, SourceKind } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { JobRecord, JobRepository } from "./repository.js";

const descriptorSchema = z.object({
  kind: z.enum(["baidu", "bilibili", "x", "web"]), contentId: z.string().min(1).max(4_096), title: z.string().min(1).max(16_384),
  author: z.string().max(4_096).optional(), canonicalUrl: z.string().url().max(8_192).optional(), publishedAt: z.string().max(128).optional(),
  canProcess: z.boolean(), reason: z.string().max(8_192).optional(), media: z.enum(["video", "audio", "text", "mixed"]),
}).strict();

export interface PublicJob { id: string; state: JobState; checkpoint: JobState | null; attempts: number; nextAttemptAt: string | null; createdAt: string; updatedAt: string; source: SourceDescriptor; error: { code: string; retryable: boolean; message: string } | null }
export interface CleanupService { cleanup(jobId: string, signal: AbortSignal): Promise<{ deferredUntil: string | null }> }
export interface DigestService {
  preview(date: string, signal: AbortSignal): Promise<{ digestId: string; date: string; itemCount: number }>;
  send(date: string, signal: AbortSignal): Promise<{ digestId: string; sent: boolean }>;
}
export interface JobServiceOptions { repository: JobRepository; connectors: Partial<Record<SourceKind, SourceConnector>>; cleanup: CleanupService; digest?: DigestService }

function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined; const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString();
}
function safeSource(source: SourceDescriptor): SourceDescriptor { const canonicalUrl = safeUrl(source.canonicalUrl); return { ...source, ...(canonicalUrl ? { canonicalUrl } : { canonicalUrl: undefined }) }; }

export class JobService {
  constructor(private readonly options: JobServiceOptions) {}

  async inspect(kind: SourceKind, source: string, signal: AbortSignal): Promise<SourceDescriptor> {
    const connector = this.options.connectors[kind];
    if (!connector) throw new AppError({ code: "SOURCE_UNAVAILABLE", retryable: false, publicMessage: `Source connector is unavailable: ${kind}` });
    const parsed = descriptorSchema.safeParse(await connector.inspect({ source, signal }));
    if (!parsed.success || parsed.data.kind !== kind) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Source connector returned invalid metadata", cause: parsed.error });
    return safeSource(parsed.data);
  }

  async create(kind: SourceKind, source: string, signal: AbortSignal): Promise<PublicJob> {
    const descriptor = await this.inspect(kind, source, signal);
    if (!descriptor.canProcess) throw new AppError({ code: "SOURCE_CANNOT_PROCESS", retryable: false, publicMessage: descriptor.reason ?? "Source cannot be processed" });
    return this.publicJob(this.options.repository.create({ sourceKey: `${kind}:${descriptor.contentId}`, source: descriptor }));
  }

  get(id: string): PublicJob {
    const job = this.options.repository.get(id); if (!job) throw new AppError({ code: "JOB_NOT_FOUND", retryable: false, publicMessage: "Job was not found" }); return this.publicJob(job);
  }

  list(input: { state?: JobState; limit: number; offset: number }): { jobs: PublicJob[]; nextCursor: string | null } {
    const rows = this.options.repository.list({ ...(input.state ? { state: input.state } : {}), limit: input.limit + 1, offset: input.offset });
    const more = rows.length > input.limit; return { jobs: rows.slice(0, input.limit).map((job) => this.publicJob(job)), nextCursor: more ? String(input.offset + input.limit) : null };
  }

  retry(id: string): PublicJob { return this.publicJob(this.options.repository.retry(id)); }
  async cleanup(id: string, signal: AbortSignal): Promise<{ jobId: string; deferredUntil: string | null }> { this.get(id); const result = await this.options.cleanup.cleanup(id, signal); return { jobId: id, deferredUntil: result.deferredUntil }; }
  async previewDigest(date: string, signal: AbortSignal) { if (!this.options.digest) this.digestUnavailable(); return this.options.digest!.preview(date, signal); }
  async sendDigest(date: string, signal: AbortSignal) { if (!this.options.digest) this.digestUnavailable(); return this.options.digest!.send(date, signal); }

  private digestUnavailable(): never { throw new AppError({ code: "DIGEST_UNAVAILABLE", retryable: false, publicMessage: "Digest delivery is unavailable until notification setup is complete" }); }
  private publicJob(job: JobRecord): PublicJob {
    const persisted = job.error as { code?: unknown; retryable?: unknown; publicMessage?: unknown } | null;
    const error = persisted && typeof persisted.code === "string" && typeof persisted.retryable === "boolean" && typeof persisted.publicMessage === "string" ? { code: persisted.code, retryable: persisted.retryable, message: persisted.publicMessage } : null;
    return { id: job.id, state: job.state, checkpoint: job.checkpoint, attempts: job.attempts, nextAttemptAt: job.nextAttemptAt, createdAt: job.createdAt, updatedAt: job.updatedAt, source: safeSource(job.source), error };
  }
}

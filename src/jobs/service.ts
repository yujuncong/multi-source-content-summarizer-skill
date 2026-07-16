import { createHash } from "node:crypto";
import { z } from "zod";

import type { JobRequest, JobState, SourceConnector, SourceDescriptor, SourceKind } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { JobRecord, JobRepository } from "./repository.js";

const descriptorSchema = z.object({
  kind: z.enum(["baidu", "bilibili", "x", "web", "local"]), contentId: z.string().min(1).max(4_096), title: z.string().min(1).max(16_384),
  author: z.string().max(4_096).optional(), canonicalUrl: z.string().url().max(8_192).optional(), publishedAt: z.string().max(128).optional(),
  canProcess: z.boolean(), reason: z.string().max(8_192).optional(), media: z.enum(["video", "audio", "text", "mixed"]),
  version: z.object({ hash: z.string().max(512).optional(), etag: z.string().max(512).optional(), modifiedAt: z.string().max(128).optional(), sizeBytes: z.number().int().nonnegative().optional(), id: z.string().max(512).optional() }).strict().optional(),
}).strict();

export interface PublicJob { id: string; state: JobState; checkpoint: JobState | null; cleanupStatus: "none" | "pending" | "done"; cleanupAttempts: number; cleanupNextAttemptAt: string | null; attempts: number; nextAttemptAt: string | null; createdAt: string; updatedAt: string; source: SourceDescriptor; request: JobRequest; versionHash: string; error: { code: string; retryable: boolean; message: string } | null }
export interface CleanupService { cleanup(jobId: string, signal: AbortSignal): Promise<{ deferredUntil: string | null }> }
export interface DigestService {
  preview(date: string, signal: AbortSignal): Promise<{ digestId: string; date: string; itemCount: number }>;
  send(date: string, signal: AbortSignal, options?: { retryTerminal?: boolean }): Promise<{ digestId: string; sent: boolean; outcome?: "sent" | "empty" | "in_progress" | "retry" | "terminal" | "cleanup"; nextAttemptAt?: string }>;
}
export interface JobServiceOptions { repository: JobRepository; connectors: Partial<Record<SourceKind, SourceConnector>>; cleanup: CleanupService; digest?: DigestService }

function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined; const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString();
}
function safeSource(source: SourceDescriptor): SourceDescriptor { const canonicalUrl = safeUrl(source.canonicalUrl); return { ...source, ...(canonicalUrl ? { canonicalUrl } : { canonicalUrl: undefined }) }; }
function reacquisitionLocator(kind: SourceKind, original: string, descriptor: SourceDescriptor): string {
  if (kind === "baidu" || kind === "local") return original;
  const candidate = descriptor.canonicalUrl ?? original;
  let url: URL;
  try { url = new URL(candidate); } catch { throw new AppError({ code: "SOURCE_LOCATOR_UNSAFE", retryable: false, publicMessage: "The public source locator is invalid" }); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new AppError({ code: "SOURCE_LOCATOR_UNSAFE", retryable: false, publicMessage: "The public source locator is unsafe" });
  url.search = ""; url.hash = "";
  return url.toString();
}
function stable(value: unknown): string { if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`; if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`; return JSON.stringify(value); }
function digest(value: unknown): string { return createHash("sha256").update(stable(value)).digest("hex"); }

export class JobService {
  constructor(private readonly options: JobServiceOptions) {}

  async inspect(kind: SourceKind, source: string, signal: AbortSignal): Promise<SourceDescriptor> {
    const connector = this.options.connectors[kind];
    if (!connector) throw new AppError({ code: "SOURCE_UNAVAILABLE", retryable: false, publicMessage: `Source connector is unavailable: ${kind}` });
    const parsed = descriptorSchema.safeParse(await connector.inspect({ source, signal }));
    if (!parsed.success || parsed.data.kind !== kind) throw new AppError({ code: "ADAPTER_OUTPUT_INVALID", retryable: false, publicMessage: "Source connector returned invalid metadata", cause: parsed.error });
    return safeSource(parsed.data);
  }

  async create(kind: SourceKind, source: string, request: JobRequest, signal: AbortSignal): Promise<PublicJob> {
    const pendingKey = digest({ kind, sourceLocator: digest(source), request }); const pendingId = this.options.repository.createPending(pendingKey, request);
    const descriptor = await this.inspect(kind, source, signal);
    if (!descriptor.canProcess) throw new AppError({ code: "SOURCE_CANNOT_PROCESS", retryable: false, publicMessage: descriptor.reason ?? "Source cannot be processed" });
    const sourceVersion = digest({ kind, contentId: descriptor.contentId, canonicalUrl: descriptor.canonicalUrl, publishedAt: descriptor.publishedAt, version: descriptor.version, sourceVersionHint: request.sourceVersionHint });
    const versionHash = `sha256:${digest({ sourceVersion, request })}`; const sourceKey = `${kind}:${descriptor.contentId}:${versionHash}`;
    return this.publicJob(this.options.repository.finalizePending(pendingId, { sourceKey, source: descriptor, sourceLocator: reacquisitionLocator(kind, source, descriptor), request, sourceVersion, versionHash }));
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
  async previewDigest(date: string, signal: AbortSignal): Promise<{ digestId: string; date: string; itemCount: number }> {
    if (!this.options.digest) this.digestUnavailable();
    const preview = await this.options.digest!.preview(date, signal);
    return { digestId: preview.digestId, date: preview.date, itemCount: preview.itemCount };
  }
  async sendDigest(date: string, signal: AbortSignal) { if (!this.options.digest) this.digestUnavailable(); return this.options.digest!.send(date, signal); }

  private digestUnavailable(): never { throw new AppError({ code: "DIGEST_UNAVAILABLE", retryable: false, publicMessage: "Digest delivery is unavailable until notification setup is complete" }); }
  private publicJob(job: JobRecord): PublicJob {
    const persisted = job.error as { code?: unknown; retryable?: unknown; publicMessage?: unknown } | null;
    const error = persisted && typeof persisted.code === "string" && typeof persisted.retryable === "boolean" && typeof persisted.publicMessage === "string" ? { code: persisted.code, retryable: persisted.retryable, message: persisted.publicMessage } : null;
    return { id: job.id, state: job.state, checkpoint: job.checkpoint, cleanupStatus: job.cleanupStatus, cleanupAttempts: job.cleanupAttempts, cleanupNextAttemptAt: job.cleanupNextAttemptAt, attempts: job.attempts, nextAttemptAt: job.nextAttemptAt, createdAt: job.createdAt, updatedAt: job.updatedAt, source: safeSource(job.source), request: job.request, versionHash: job.versionHash, error };
  }
}

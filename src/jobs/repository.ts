import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import type { JobRequest, JobState, SourceDescriptor } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertTransition } from "./state-machine.js";

export interface CreateJobInput {
  sourceKey: string;
  sourceLocator?: string;
  source: SourceDescriptor;
  request?: JobRequest;
  sourceVersion?: string;
  versionHash?: string;
}

export interface JobRecord {
  id: string;
  sourceKey: string;
  sourceLocator: string;
  source: SourceDescriptor;
  request: JobRequest;
  sourceVersion: string;
  versionHash: string;
  cleanupStatus: "none" | "pending" | "done";
  cleanupRetained: string[];
  cleanupAttempts: number;
  cleanupNextAttemptAt: string | null;
  cleanupError: unknown;
  state: JobState;
  checkpoint: JobState | null;
  error: unknown;
  claimedAt: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  failedAt: string | null;
  expiresAt: string | null;
  publishingVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ListJobsOptions {
  state?: JobState;
  limit?: number;
  offset?: number;
}

export interface ArtifactRecord { id: string; jobId: string; kind: string; path: string; metadata: unknown; createdAt: string }
export interface JobEventRecord { from: JobState; to: JobState; createdAt: string }
export interface ClaimOptions { workerId: string; leaseMs?: number; now?: Date }
export interface ClaimedJob extends JobRecord { claimToken: string }
export interface FailureOptions { maxAttempts: number; delayMs: number; now?: Date }
export interface OwnedArtifactInput { kind: string; path: string; metadata: unknown }

export interface DigestRecord {
  id: string;
  digestKey: string;
  target: string;
  digestDate: string;
  status: "pending" | "sending" | "failed" | "dead" | "cleanup" | "cleanup_dead" | "sent";
  attempts: number;
  leaseToken: string | null;
  leaseUntil: string | null;
  nextAttemptAt: string | null;
  steps: Record<string, string>;
  receipt: Record<string, unknown> | null;
  attachmentPath: string | null;
  cleanupAttempts: number;
  cleanupNextAttemptAt: string | null;
  cleanupError: unknown;
  sentAt: string | null;
}

interface DigestRow {
  id: string;
  digest_key: string;
  target: string;
  digest_date: string;
  status: DigestRecord["status"];
  attempts: number;
  lease_token: string | null;
  lease_until: string | null;
  next_attempt_at: string | null;
  steps_json: string;
  receipt_json: string | null;
  attachment_path: string | null;
  cleanup_attempts: number;
  cleanup_next_attempt_at: string | null;
  cleanup_error_json: string | null;
  sent_at: string | null;
}

interface JobRow {
  id: string;
  source_key: string;
  source_locator: string;
  source_json: string;
  request_json: string;
  source_version: string;
  version_hash: string;
  cleanup_status: "none" | "pending" | "done";
  cleanup_retained_json: string;
  cleanup_attempts: number;
  cleanup_next_attempt_at: string | null;
  cleanup_error_json: string | null;
  state: JobState;
  checkpoint_state: JobState | null;
  error_json: string | null;
  claimed_at: string | null;
  attempts: number;
  next_attempt_at: string | null;
  failed_at: string | null;
  expires_at: string | null;
  publishing_verified: number;
  worker_token: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
}

function toJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    sourceKey: row.source_key,
    sourceLocator: row.source_locator,
    source: JSON.parse(row.source_json) as SourceDescriptor,
    request: JSON.parse(row.request_json) as JobRequest,
    sourceVersion: row.source_version,
    versionHash: row.version_hash,
    cleanupStatus: row.cleanup_status,
    cleanupRetained: JSON.parse(row.cleanup_retained_json) as string[],
    cleanupAttempts: row.cleanup_attempts,
    cleanupNextAttemptAt: row.cleanup_next_attempt_at,
    cleanupError: row.cleanup_error_json === null ? null : JSON.parse(row.cleanup_error_json),
    state: row.state,
    checkpoint: row.checkpoint_state,
    error: row.error_json === null ? null : (JSON.parse(row.error_json) as unknown),
    claimedAt: row.claimed_at,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    failedAt: row.failed_at,
    expiresAt: row.expires_at,
    publishingVerified: row.publishing_verified === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toDigest(row: DigestRow): DigestRecord {
  return { id: row.id, digestKey: row.digest_key, target: row.target, digestDate: row.digest_date, status: row.status, attempts: row.attempts, leaseToken: row.lease_token, leaseUntil: row.lease_until, nextAttemptAt: row.next_attempt_at, steps: JSON.parse(row.steps_json) as Record<string, string>, receipt: row.receipt_json ? JSON.parse(row.receipt_json) as Record<string, unknown> : null, attachmentPath: row.attachment_path, cleanupAttempts: row.cleanup_attempts, cleanupNextAttemptAt: row.cleanup_next_attempt_at, cleanupError: row.cleanup_error_json ? JSON.parse(row.cleanup_error_json) : null, sentAt: row.sent_at };
}

function serializeError(error: AppError): string {
  return JSON.stringify({
    code: error.code,
    retryable: error.retryable,
    publicMessage: error.publicMessage,
  });
}

function sanitizeCanonicalUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function toPersistedSource(source: SourceDescriptor): SourceDescriptor {
  const persisted: SourceDescriptor = {
    kind: source.kind,
    contentId: source.contentId,
    title: source.title,
    canProcess: source.canProcess,
    media: source.media,
  };
  if (source.author !== undefined) persisted.author = source.author;
  if (source.canonicalUrl !== undefined) {
    const canonicalUrl = sanitizeCanonicalUrl(source.canonicalUrl);
    if (canonicalUrl !== undefined) persisted.canonicalUrl = canonicalUrl;
  }
  if (source.publishedAt !== undefined) persisted.publishedAt = source.publishedAt;
  if (source.reason !== undefined) persisted.reason = source.reason;
  if (source.version !== undefined) persisted.version = source.version;
  return persisted;
}

function assertDigestDate(digestDate: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(digestDate)) {
    throw new RangeError("digest date must be a valid YYYY-MM-DD UTC calendar date");
  }
  const parsed = new Date(`${digestDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== digestDate) {
    throw new RangeError("digest date must be a valid YYYY-MM-DD UTC calendar date");
  }
}

export class JobRepository {
  constructor(private readonly database: Database.Database) {}

  create(input: CreateJobInput): JobRecord {
    const existing = this.database
      .prepare("SELECT * FROM jobs WHERE source_key = ?")
      .get(input.sourceKey) as JobRow | undefined;
    if (existing) return toJob(existing);

    const id = randomUUID();
    const now = new Date().toISOString();
    const source = toPersistedSource(input.source);
    const request = input.request ?? { summaryInstructions: "Summarize the source", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "key", maxCount: 8 } };
    const insert = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT OR IGNORE INTO jobs
            (id, source_key, source_locator, source_json, request_json, source_version, version_hash, state, checkpoint_state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, ?)`,
        )
        .run(id, input.sourceKey, input.sourceLocator ?? source.canonicalUrl ?? source.contentId, JSON.stringify(source), JSON.stringify(request), input.sourceVersion ?? "legacy", input.versionHash ?? input.sourceKey, now, now);
      const job = this.database
        .prepare("SELECT * FROM jobs WHERE source_key = ?")
        .get(input.sourceKey) as JobRow;
      this.database
        .prepare("INSERT OR IGNORE INTO source_versions (source_key, job_id, created_at) VALUES (?, ?, ?)")
        .run(input.sourceKey, job.id, now);
      return job;
    });

    return toJob(insert());
  }

  createPending(pendingKey: string, request: JobRequest): string {
    const id = randomUUID(); const now = new Date().toISOString(); this.database.prepare("INSERT OR IGNORE INTO pending_job_requests (id, pending_key, request_json, created_at) VALUES (?, ?, ?, ?)").run(id, pendingKey, JSON.stringify(request), now);
    return (this.database.prepare("SELECT id FROM pending_job_requests WHERE pending_key = ?").get(pendingKey) as { id: string }).id;
  }

  finalizePending(pendingId: string, input: CreateJobInput): JobRecord {
    const run = this.database.transaction(() => { const job = this.create(input); this.database.prepare("DELETE FROM pending_job_requests WHERE id = ?").run(pendingId); return job; }); return run();
  }

  get(id: string): JobRecord | undefined {
    const row = this.database.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? toJob(row) : undefined;
  }

  list(options: ListJobsOptions = {}): JobRecord[] {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    const offset = options.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) throw new RangeError("offset must be a non-negative integer");

    const rows = options.state
      ? (this.database
          .prepare("SELECT * FROM jobs WHERE state = ? ORDER BY created_at, rowid LIMIT ? OFFSET ?")
          .all(options.state, limit, offset) as JobRow[])
      : (this.database.prepare("SELECT * FROM jobs ORDER BY created_at, rowid LIMIT ? OFFSET ?").all(limit, offset) as JobRow[]);
    return rows.map(toJob);
  }

  transition(id: string, to: JobState): JobRecord {
    return this.transitionWithError(id, to, null);
  }

  fail(id: string, error: AppError): JobRecord {
    return this.transitionWithError(id, "failed", serializeError(error));
  }

  recordFailure(id: string, error: AppError, options: FailureOptions, claimToken?: string): JobRecord {
    const run = this.database.transaction(() => {
      const current = this.requireJob(id);
      if (claimToken) this.assertOwnership(id, claimToken, options.now ?? new Date());
      else this.assertUnclaimed(current);
      assertTransition(current.state, "failed", current.checkpoint_state ?? undefined);
      const now = options.now ?? new Date(); const failedAt = now.toISOString(); const attempts = current.attempts + 1;
      const nextAttemptAt = error.retryable && attempts < options.maxAttempts ? new Date(now.getTime() + options.delayMs).toISOString() : null;
      const expiresAt = new Date(now.getTime() + 86_400_000).toISOString();
      this.database.prepare(`UPDATE jobs SET state = 'failed', checkpoint_state = ?, error_json = ?, attempts = ?, next_attempt_at = ?, failed_at = ?, expires_at = ?, worker_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`)
        .run(current.state, serializeError(error), attempts, nextAttemptAt, failedAt, expiresAt, failedAt, id);
      this.appendEvent(id, current.state, "failed", serializeError(error), failedAt);
      return this.requireJob(id);
    });
    return toJob(run());
  }

  claimNext(options: ClaimOptions = { workerId: "legacy-worker" }): ClaimedJob | undefined {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const nowDate = options.now ?? new Date(); const now = nowDate.toISOString(); const leaseUntil = new Date(nowDate.getTime() + (options.leaseMs ?? 60_000)).toISOString();
      const row = this.database
        .prepare(`SELECT * FROM jobs WHERE
          state = 'queued'
          OR (state IN ('acquiring','transcribing','analyzing','summarizing','publishing') AND (lease_until IS NULL OR lease_until <= ?))
          OR (state = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
          OR (state = 'completed' AND cleanup_status = 'pending' AND (cleanup_next_attempt_at IS NULL OR cleanup_next_attempt_at <= ?) AND (lease_until IS NULL OR lease_until <= ?))
          ORDER BY created_at, rowid LIMIT 1`)
        .get(now, now, now, now) as JobRow | undefined;
      if (!row) {
        this.database.exec("COMMIT");
        return undefined;
      }

      const resumed = row.state === "failed" ? row.checkpoint_state : row.state === "queued" ? "acquiring" : row.state;
      const checkpoint = row.state === "completed" ? row.checkpoint_state : resumed;
      if (!resumed) throw new AppError({ code: "JOB_STATE_INVALID", retryable: false, publicMessage: "Job checkpoint is invalid" });
      if (row.state === "queued" || row.state === "failed") {
        assertTransition(row.state, resumed, row.checkpoint_state ?? undefined);
        this.appendEvent(row.id, row.state, resumed, null, now);
      }
      const claimToken = randomUUID();
      this.database.prepare(`UPDATE jobs SET state = ?, checkpoint_state = ?, claimed_at = ?, error_json = NULL, worker_token = ?, worker_id = ?, lease_until = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`)
        .run(resumed, checkpoint, now, claimToken, options.workerId, leaseUntil, now, row.id);
      const claimed = this.requireJob(row.id);
      this.database.exec("COMMIT");
      return { ...toJob(claimed), claimToken };
    } catch (error) {
      if (this.database.inTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  releaseClaim(id: string, claimToken: string): void {
    this.database.prepare("UPDATE jobs SET worker_token = NULL, worker_id = NULL, lease_until = NULL WHERE id = ? AND worker_token = ?").run(id, claimToken);
  }

  renewClaim(id: string, claimToken: string, leaseMs: number, now: Date = new Date()): boolean {
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    const result = this.database.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND (state IN ('acquiring','transcribing','analyzing','summarizing','publishing') OR (state = 'completed' AND cleanup_status = 'pending'))`).run(leaseUntil, id, claimToken, now.toISOString());
    return result.changes === 1;
  }

  assertOwnership(id: string, claimToken: string, now: Date = new Date()): void {
    const owned = this.database.prepare("SELECT 1 FROM jobs WHERE id = ? AND worker_token = ? AND lease_until > ?").get(id, claimToken, now.toISOString());
    if (!owned) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost" });
  }

  transitionOwned(id: string, claimToken: string, to: JobState): JobRecord {
    this.assertOwnership(id, claimToken); return this.transitionWithError(id, to, null, claimToken);
  }

  cancelOwned(id: string, claimToken: string): JobRecord { this.assertOwnership(id, claimToken); return this.transitionWithError(id, "cancelled", null, claimToken); }

  recordFailureOwned(id: string, claimToken: string, error: AppError, options: FailureOptions): JobRecord {
    this.assertOwnership(id, claimToken); return this.recordFailure(id, error, options, claimToken);
  }

  cancel(id: string): JobRecord { return this.transitionWithError(id, "cancelled", null); }

  markPublishingVerified(id: string, claimToken?: string): void {
    const now = new Date().toISOString(); const result = claimToken
      ? this.database.prepare("UPDATE jobs SET publishing_verified = 1, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ?").run(now, id, claimToken, now)
      : this.database.prepare("UPDATE jobs SET publishing_verified = 1, updated_at = ? WHERE id = ? AND worker_token IS NULL").run(now, id);
    if (result.changes !== 1) throw new AppError({ code: claimToken ? "JOB_LEASE_LOST" : "JOB_OWNERSHIP_REQUIRED", retryable: true, publicMessage: "Job ownership was lost" });
  }

  completePublishingOwned(id: string, claimToken: string, retainedPaths: readonly string[]): JobRecord {
    const run = this.database.transaction(() => {
      this.assertOwnership(id, claimToken); const current = this.requireJob(id); if (current.state !== "publishing") throw new AppError({ code: "JOB_STATE_CONFLICT", retryable: true, publicMessage: "Publishing state changed" });
      const now = new Date().toISOString(); const changed = this.database.prepare("UPDATE jobs SET state = 'completed', checkpoint_state = 'publishing', publishing_verified = 1, completed_at = ?, cleanup_status = 'pending', cleanup_retained_json = ?, cleanup_attempts = 0, cleanup_next_attempt_at = NULL, cleanup_error_json = NULL, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = 'publishing'").run(now, JSON.stringify([...retainedPaths]), now, id, claimToken, now);
      if (changed.changes !== 1) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost" }); this.appendEvent(id, "publishing", "completed", null, now); return toJob(this.requireJob(id));
    }); return run();
  }

  markCleanupDoneOwned(id: string, claimToken: string): JobRecord {
    const run = this.database.transaction(() => { this.assertOwnership(id, claimToken); const now = new Date().toISOString(); const changed = this.database.prepare("UPDATE jobs SET cleanup_status = 'done', cleanup_next_attempt_at = NULL, cleanup_error_json = NULL, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = 'completed' AND cleanup_status = 'pending'").run(now, id, claimToken, now); if (changed.changes !== 1) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job cleanup ownership was lost" }); return toJob(this.requireJob(id)); }); return run();
  }

  recordCleanupFailureOwned(id: string, claimToken: string, error: AppError, delayMs: number): JobRecord {
    const run = this.database.transaction(() => {
      this.assertOwnership(id, claimToken); const current = this.requireJob(id); const attempts = current.cleanup_attempts + 1; const nowDate = new Date(); const now = nowDate.toISOString(); const next = new Date(nowDate.getTime() + Math.max(1, Math.min(delayMs, 60_000))).toISOString();
      const changed = this.database.prepare("UPDATE jobs SET cleanup_attempts = ?, cleanup_next_attempt_at = ?, cleanup_error_json = ?, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = 'completed' AND cleanup_status = 'pending'").run(attempts, next, serializeError(error), now, id, claimToken, now);
      if (changed.changes !== 1) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job cleanup ownership was lost" }); return toJob(this.requireJob(id));
    }); return run();
  }

  putArtifact(jobId: string, kind: string, artifactPath: string, metadata: unknown): ArtifactRecord {
    this.assertUnclaimed(this.requireJob(jobId));
    const existing = this.getArtifact(jobId, kind); if (existing) return existing;
    const id = randomUUID(); const now = new Date().toISOString();
    this.database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, jobId, kind, artifactPath, JSON.stringify(metadata), now);
    return this.getArtifact(jobId, kind)!;
  }

  putArtifactOwned(jobId: string, claimToken: string, artifact: OwnedArtifactInput): ArtifactRecord {
    const run = this.database.transaction(() => { this.assertOwnership(jobId, claimToken); return this.upsertArtifact(jobId, artifact); });
    return run();
  }

  commitStageOwned(input: { jobId: string; claimToken: string; expectedState: JobState; nextState: JobState; artifacts: readonly OwnedArtifactInput[]; deleteKinds?: readonly string[] }): JobRecord {
    const run = this.database.transaction(() => {
      this.assertOwnership(input.jobId, input.claimToken); const current = this.requireJob(input.jobId);
      if (current.state !== input.expectedState) throw new AppError({ code: "JOB_STATE_CONFLICT", retryable: true, publicMessage: "Job state changed during stage commit" });
      assertTransition(current.state, input.nextState, current.checkpoint_state ?? undefined);
      for (const kind of input.deleteKinds ?? []) this.database.prepare("DELETE FROM artifacts WHERE job_id = ? AND kind = ?").run(input.jobId, kind);
      for (const artifact of input.artifacts) this.upsertArtifact(input.jobId, artifact);
      const now = new Date().toISOString();
      const changed = this.database.prepare("UPDATE jobs SET state = ?, checkpoint_state = ?, error_json = NULL, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = ?")
        .run(input.nextState, input.nextState, now, input.jobId, input.claimToken, now, input.expectedState);
      if (changed.changes !== 1) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost" });
      this.appendEvent(input.jobId, input.expectedState, input.nextState, null, now); return toJob(this.requireJob(input.jobId));
    });
    return run();
  }

  commitArtifactsOwned(jobId: string, claimToken: string, artifacts: readonly OwnedArtifactInput[], deleteKinds: readonly string[] = []): void {
    const run = this.database.transaction(() => { this.assertOwnership(jobId, claimToken); for (const kind of deleteKinds) this.database.prepare("DELETE FROM artifacts WHERE job_id = ? AND kind = ?").run(jobId, kind); for (const artifact of artifacts) this.upsertArtifact(jobId, artifact); }); run();
  }

  rewindOwned(jobId: string, claimToken: string, to: JobState): JobRecord {
    const run = this.database.transaction(() => {
      this.assertOwnership(jobId, claimToken); const current = this.requireJob(jobId); const now = new Date().toISOString();
      const recoveryTargets: Partial<Record<JobState, readonly JobState[]>> = { transcribing: ["acquiring"], analyzing: ["acquiring", "transcribing"], summarizing: ["acquiring", "transcribing", "analyzing"], publishing: ["acquiring", "transcribing", "analyzing", "summarizing"] };
      if (!recoveryTargets[current.state]?.includes(to)) throw new AppError({ code: "JOB_RECOVERY_TRANSITION_INVALID", retryable: false, publicMessage: `Invalid recovery rewind from ${current.state} to ${to}` });
      const stages = ["acquired", "transcript", "frames", "summary", "publish_receipt"] as const; const start: Record<"acquiring" | "transcribing" | "analyzing" | "summarizing", number> = { acquiring: 0, transcribing: 1, analyzing: 2, summarizing: 3 };
      const targetIndex = start[to as keyof typeof start]; if (targetIndex === undefined) throw new AppError({ code: "JOB_RECOVERY_TRANSITION_INVALID", retryable: false, publicMessage: "Recovery target is not a stage checkpoint" });
      const ids = new Set<string>();
      for (const stage of stages.slice(targetIndex)) {
        const main = this.getArtifact(jobId, stage); if (main) { ids.add(main.id); const fileKinds = (main.metadata as { fileKinds?: unknown }).fileKinds; if (Array.isArray(fileKinds)) for (const kind of fileKinds) if (typeof kind === "string") { const file = this.getArtifact(jobId, kind); if (file) ids.add(file.id); } }
        for (const row of this.database.prepare("SELECT id FROM artifacts WHERE job_id = ? AND kind LIKE ?").all(jobId, `${stage}_file_%`) as Array<{ id: string }>) ids.add(row.id);
      }
      for (const artifactId of ids) this.database.prepare("UPDATE artifacts SET kind = 'stale_' || kind || '_' || replace(id, '-', '') WHERE id = ? AND job_id = ?").run(artifactId, jobId);
      const changed = this.database.prepare("UPDATE jobs SET state = ?, checkpoint_state = ?, publishing_verified = 0, updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ?")
        .run(to, to, now, jobId, claimToken, now);
      if (changed.changes !== 1) throw new AppError({ code: "JOB_LEASE_LOST", retryable: true, publicMessage: "Job ownership was lost" });
      this.appendEvent(jobId, current.state, to, JSON.stringify({ code: "CHECKPOINT_INVALID" }), now); return toJob(this.requireJob(jobId));
    }); return run();
  }

  getArtifact(jobId: string, kind: string): ArtifactRecord | undefined {
    const row = this.database.prepare("SELECT * FROM artifacts WHERE job_id = ? AND kind = ?").get(jobId, kind) as { id: string; job_id: string; kind: string; path: string; metadata_json: string; created_at: string } | undefined;
    return row ? { id: row.id, jobId: row.job_id, kind: row.kind, path: row.path, metadata: JSON.parse(row.metadata_json), createdAt: row.created_at } : undefined;
  }

  listArtifacts(jobId: string): ArtifactRecord[] {
    return (this.database.prepare("SELECT * FROM artifacts WHERE job_id = ? ORDER BY rowid").all(jobId) as Array<{ id: string; job_id: string; kind: string; path: string; metadata_json: string; created_at: string }>).map((row) => ({ id: row.id, jobId: row.job_id, kind: row.kind, path: row.path, metadata: JSON.parse(row.metadata_json), createdAt: row.created_at }));
  }

  listEvents(jobId: string): JobEventRecord[] {
    return (this.database.prepare("SELECT from_state, to_state, created_at FROM job_events WHERE job_id = ? ORDER BY id").all(jobId) as Array<{ from_state: JobState; to_state: JobState; created_at: string }>).map((row) => ({ from: row.from_state, to: row.to_state, createdAt: row.created_at }));
  }

  getCleanupJob(jobId: string): { state: string; publishingVerified: boolean; failedAt: string | null; expiresAt: string | null } | undefined {
    const job = this.get(jobId); return job ? { state: job.state, publishingVerified: job.publishingVerified, failedAt: job.failedAt, expiresAt: job.expiresAt } : undefined;
  }

  setFailedCacheExpiry(jobId: string, expiresAt: string): void {
    this.database.prepare("UPDATE jobs SET expires_at = ?, updated_at = ? WHERE id = ? AND state = 'failed'").run(expiresAt, new Date().toISOString(), jobId);
  }

  retry(id: string): JobRecord {
    const job = this.get(id); if (!job) throw new AppError({ code: "JOB_NOT_FOUND", retryable: false, publicMessage: "Job was not found" });
    const error = job.error as { retryable?: unknown } | null;
    if (job.state !== "failed" || error?.retryable !== true || !job.checkpoint || !job.nextAttemptAt) throw new AppError({ code: "JOB_NOT_RETRYABLE", retryable: false, publicMessage: "Job cannot be retried" });
    this.database.prepare("UPDATE jobs SET next_attempt_at = ?, updated_at = ? WHERE id = ?").run(new Date(0).toISOString(), new Date().toISOString(), id);
    return this.get(id)!;
  }

  markDigestSent(digestDate: string): DigestRecord {
    assertDigestDate(digestDate);
    const id = randomUUID(); const key = `legacy:${digestDate}`;
    const now = new Date().toISOString();
    this.database
      .prepare("INSERT OR IGNORE INTO digests (id, digest_key, target, digest_date, status, receipt_json, created_at, updated_at, sent_at) VALUES (?, ?, 'legacy', ?, 'sent', '{}', ?, ?, ?)")
      .run(id, key, digestDate, now, now, now);
    return toDigest(
      this.database.prepare("SELECT * FROM digests WHERE target = 'legacy' AND digest_date = ?").get(digestDate) as DigestRow,
    );
  }

  listDigestJobs(start: string, end: string): Array<JobRecord & { artifacts: ArtifactRecord[] }> {
    const rows = this.database.prepare(`SELECT * FROM jobs WHERE
      (state = 'completed' AND publishing_verified = 1 AND completed_at >= ? AND completed_at < ?)
      OR (state = 'failed' AND failed_at >= ? AND failed_at < ?)
      ORDER BY COALESCE(failed_at, updated_at), rowid`).all(start, end, start, end) as JobRow[];
    return rows.map((row) => { const job = toJob(row); return { ...job, artifacts: this.listArtifacts(job.id) }; });
  }

  claimDigest(input: { digestKey: string; target: string; date: string; now: Date; leaseMs?: number }): { record: DigestRecord; claimed: boolean; token?: string } {
    assertDigestDate(input.date); const token = randomUUID(); const now = input.now.toISOString(); const lease = new Date(input.now.getTime() + (input.leaseMs ?? 10 * 60_000)).toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare(`INSERT OR IGNORE INTO digests (id, digest_key, target, digest_date, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)`).run(randomUUID(), input.digestKey, input.target, input.date, now, now);
      const row = this.database.prepare("SELECT * FROM digests WHERE digest_key = ?").get(input.digestKey) as DigestRow;
      if (row.target !== input.target || row.digest_date !== input.date) throw new Error("Digest identity conflict");
      const eligible = (row.status === "pending" || (row.status === "failed" && (!row.next_attempt_at || row.next_attempt_at <= now)) || (row.status === "sending" && (!row.lease_until || row.lease_until <= now)));
      let claimed = false;
      if (eligible) claimed = this.database.prepare("UPDATE digests SET status = 'sending', lease_token = ?, lease_until = ?, updated_at = ? WHERE digest_key = ? AND status IN ('pending','failed','sending')").run(token, lease, now, input.digestKey).changes === 1;
      const current = this.database.prepare("SELECT * FROM digests WHERE digest_key = ?").get(input.digestKey) as DigestRow; this.database.exec("COMMIT");
      return { record: toDigest(current), claimed, ...(claimed ? { token } : {}) };
    } catch (error) { if (this.database.inTransaction) this.database.exec("ROLLBACK"); throw error; }
  }

  getDigest(digestKey: string): DigestRecord | undefined { const row = this.database.prepare("SELECT * FROM digests WHERE digest_key = ?").get(digestKey) as DigestRow | undefined; return row ? toDigest(row) : undefined; }

  renewDigest(digestKey: string, token: string, now: Date, leaseMs = 10 * 60_000): void { const current = now.toISOString(); const until = new Date(now.getTime() + leaseMs).toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET lease_until = ?, updated_at = ? WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status IN ('sending','cleanup')", until, current, digestKey, token, current); }
  setDigestAttachment(digestKey: string, token: string, attachmentPath: string, now = new Date()): void { const current = now.toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET attachment_path = ?, updated_at = ? WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'sending'", attachmentPath, current, digestKey, token, current); }
  putDigestStep(digestKey: string, token: string, name: string, value: string, now = new Date()): void { const row = this.requireOwnedDigest(digestKey, token, now, "sending"); const steps = { ...JSON.parse(row.steps_json) as Record<string, string>, [name]: value }; const current = now.toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET steps_json = ?, updated_at = ? WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'sending'", JSON.stringify(steps), current, digestKey, token, current); }
  beginDigestCleanup(digestKey: string, token: string, receipt: Record<string, unknown>, now: Date): DigestRecord { const current = now.toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET status = 'cleanup', receipt_json = ?, sent_at = ?, updated_at = ?, next_attempt_at = NULL, error_json = NULL WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'sending'", JSON.stringify(receipt), current, current, digestKey, token, current); return this.getDigest(digestKey)!; }
  claimDigestCleanup(digestKey: string, now: Date, leaseMs = 10 * 60_000): { record: DigestRecord; token?: string } { const token = randomUUID(); const current = now.toISOString(); const until = new Date(now.getTime() + leaseMs).toISOString(); const changed = this.database.prepare("UPDATE digests SET lease_token = ?, lease_until = ?, updated_at = ? WHERE digest_key = ? AND status = 'cleanup' AND (lease_until IS NULL OR lease_until <= ?) AND (cleanup_next_attempt_at IS NULL OR cleanup_next_attempt_at <= ?)").run(token, until, current, digestKey, current, current).changes; return { record: this.getDigest(digestKey)!, ...(changed === 1 ? { token } : {}) }; }
  finishDigestCleanup(digestKey: string, token: string, now: Date): DigestRecord { const current = now.toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET status = 'sent', attachment_path = NULL, cleanup_next_attempt_at = NULL, cleanup_error_json = NULL, updated_at = ?, lease_token = NULL, lease_until = NULL WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'cleanup'", current, digestKey, token, current); return this.getDigest(digestKey)!; }
  failDigestCleanup(digestKey: string, token: string, now: Date, maxAttempts = 5): DigestRecord { const row = this.requireOwnedDigest(digestKey, token, now, "cleanup"); const attempts = row.cleanup_attempts + 1; const dead = attempts >= maxAttempts; const next = dead ? null : new Date(now.getTime() + Math.min(3_600_000, 1_000 * 2 ** Math.min(attempts - 1, 10))).toISOString(); const current = now.toISOString(); const safe = JSON.stringify({ code: "DIGEST_ATTACHMENT_CLEANUP_FAILED", retryable: !dead, publicMessage: "Digest attachment cleanup failed" }); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET status = ?, cleanup_attempts = ?, cleanup_next_attempt_at = ?, cleanup_error_json = ?, updated_at = ?, lease_token = NULL, lease_until = NULL WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'cleanup'", dead ? "cleanup_dead" : "cleanup", attempts, next, safe, current, digestKey, token, current); return this.getDigest(digestKey)!; }
  failDigest(digestKey: string, token: string, error: AppError, now: Date, maxAttempts = 5): void { const row = this.requireOwnedDigest(digestKey, token, now, "sending"); const attempts = row.attempts + 1; const dead = !error.retryable || attempts >= maxAttempts; const requested = Math.min(24 * 60 * 60_000, Math.max(0, error.retryAfterMs ?? 0)); const delay = Math.max(requested, 1_000 * 2 ** Math.min(attempts - 1, 10)); const next = dead ? null : new Date(now.getTime() + delay).toISOString(); const safe = JSON.stringify({ code: error.code, retryable: error.retryable, publicMessage: error.publicMessage }); const current = now.toISOString(); this.ownedDigestUpdate(digestKey, token, "UPDATE digests SET status = ?, attempts = ?, next_attempt_at = ?, error_json = ?, updated_at = ?, lease_token = NULL, lease_until = NULL WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = 'sending'", dead ? "dead" : "failed", attempts, next, safe, current, digestKey, token, current); }
  resetDeadDigest(digestKey: string, now: Date): DigestRecord { const current = now.toISOString(); const changed = this.database.prepare("UPDATE digests SET status = 'failed', next_attempt_at = ?, updated_at = ? WHERE digest_key = ? AND status = 'dead'").run(current, current, digestKey).changes; if (changed !== 1) throw new AppError({ code: "DIGEST_NOT_TERMINAL", retryable: false, publicMessage: "Digest is not terminal" }); return this.getDigest(digestKey)!; }

  private requireOwnedDigest(digestKey: string, token: string, now: Date, status: "sending" | "cleanup"): DigestRow { const row = this.database.prepare("SELECT * FROM digests WHERE digest_key = ? AND lease_token = ? AND lease_until > ? AND status = ?").get(digestKey, token, now.toISOString(), status) as DigestRow | undefined; if (!row) throw new AppError({ code: "DIGEST_LEASE_LOST", retryable: true, publicMessage: "Digest ownership was lost" }); return row; }
  private ownedDigestUpdate(digestKey: string, token: string, sql: string, ...args: unknown[]): void { if (this.database.prepare(sql).run(...args).changes !== 1) throw new AppError({ code: "DIGEST_LEASE_LOST", retryable: true, publicMessage: "Digest ownership was lost" }); }

  private transitionWithError(id: string, to: JobState, errorJson: string | null, claimToken?: string): JobRecord {
    const run = this.database.transaction(() => {
      const current = this.requireJob(id);
      if (claimToken) this.assertOwnership(id, claimToken);
      else this.assertUnclaimed(current);
      assertTransition(current.state, to, current.checkpoint_state ?? undefined);
      const now = new Date().toISOString();
      const checkpoint =
        to === "failed"
          ? current.state
          : to === "completed" || to === "cancelled"
            ? current.checkpoint_state
            : to;
      this.database
        .prepare(
          `UPDATE jobs
           SET state = ?, checkpoint_state = ?, error_json = ?, worker_token = CASE WHEN ? IN ('completed','cancelled','failed') THEN NULL ELSE worker_token END, lease_until = CASE WHEN ? IN ('completed','cancelled','failed') THEN NULL ELSE lease_until END, updated_at = ?
           WHERE id = ?`,
        )
        .run(to, checkpoint, errorJson, to, to, now, id);
      this.appendEvent(id, current.state, to, errorJson, now);
      return this.requireJob(id);
    });
    return toJob(run());
  }

  private requireJob(id: string): JobRow {
    const row = this.database.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    if (!row) {
      throw new AppError({
        code: "JOB_NOT_FOUND",
        retryable: false,
        publicMessage: `Job not found: ${id}`,
      });
    }
    return row;
  }

  private assertUnclaimed(job: JobRow): void {
    if (job.worker_token) throw new AppError({ code: "JOB_OWNERSHIP_REQUIRED", retryable: true, publicMessage: "Active job mutation requires its current ownership lease" });
  }

  private upsertArtifact(jobId: string, artifact: OwnedArtifactInput): ArtifactRecord {
    const existing = this.getArtifact(jobId, artifact.kind); if (existing && existing.path !== artifact.path) throw new AppError({ code: "ARTIFACT_KIND_CONFLICT", retryable: false, publicMessage: "Artifact kind already refers to a different registered path" }); const id = existing?.id ?? randomUUID(); const now = new Date().toISOString();
    this.database.prepare(`INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id, kind) DO UPDATE SET path = excluded.path, metadata_json = excluded.metadata_json, created_at = excluded.created_at`)
      .run(id, jobId, artifact.kind, artifact.path, JSON.stringify(artifact.metadata), now);
    return this.getArtifact(jobId, artifact.kind)!;
  }

  private appendEvent(
    jobId: string,
    from: JobState,
    to: JobState,
    errorJson: string | null,
    createdAt: string,
  ): void {
    this.database
      .prepare(
        `INSERT INTO job_events (job_id, from_state, to_state, error_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(jobId, from, to, errorJson, createdAt);
  }
}

import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import type { JobState, SourceDescriptor } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertTransition } from "./state-machine.js";

export interface CreateJobInput {
  sourceKey: string;
  source: SourceDescriptor;
}

export interface JobRecord {
  id: string;
  sourceKey: string;
  source: SourceDescriptor;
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
export interface FailureOptions { maxAttempts: number; delayMs: number; now?: Date }

export interface DigestRecord {
  id: string;
  digestDate: string;
  sentAt: string;
}

interface DigestRow {
  id: string;
  digest_date: string;
  sent_at: string;
}

interface JobRow {
  id: string;
  source_key: string;
  source_json: string;
  state: JobState;
  checkpoint_state: JobState | null;
  error_json: string | null;
  claimed_at: string | null;
  attempts: number;
  next_attempt_at: string | null;
  failed_at: string | null;
  expires_at: string | null;
  publishing_verified: number;
  created_at: string;
  updated_at: string;
}

function toJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    sourceKey: row.source_key,
    source: JSON.parse(row.source_json) as SourceDescriptor,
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
  return { id: row.id, digestDate: row.digest_date, sentAt: row.sent_at };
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
    const insert = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT OR IGNORE INTO jobs
            (id, source_key, source_json, state, checkpoint_state, created_at, updated_at)
           VALUES (?, ?, ?, 'queued', 'queued', ?, ?)`,
        )
        .run(id, input.sourceKey, JSON.stringify(source), now, now);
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

  recordFailure(id: string, error: AppError, options: FailureOptions): JobRecord {
    const run = this.database.transaction(() => {
      const current = this.requireJob(id);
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

  claimNext(options: ClaimOptions = { workerId: "legacy-worker" }): JobRecord | undefined {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const nowDate = options.now ?? new Date(); const now = nowDate.toISOString(); const leaseUntil = new Date(nowDate.getTime() + (options.leaseMs ?? 60_000)).toISOString();
      const row = this.database
        .prepare(`SELECT * FROM jobs WHERE
          state = 'queued'
          OR (state IN ('acquiring','transcribing','analyzing','summarizing','publishing') AND (lease_until IS NULL OR lease_until <= ?))
          OR (state = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
          ORDER BY created_at, rowid LIMIT 1`)
        .get(now, now) as JobRow | undefined;
      if (!row) {
        this.database.exec("COMMIT");
        return undefined;
      }

      const resumed = row.state === "failed" ? row.checkpoint_state : row.state === "queued" ? "acquiring" : row.state;
      if (!resumed) throw new AppError({ code: "JOB_STATE_INVALID", retryable: false, publicMessage: "Job checkpoint is invalid" });
      if (row.state === "queued" || row.state === "failed") {
        assertTransition(row.state, resumed, row.checkpoint_state ?? undefined);
        this.appendEvent(row.id, row.state, resumed, null, now);
      }
      this.database.prepare(`UPDATE jobs SET state = ?, checkpoint_state = ?, claimed_at = ?, error_json = NULL, worker_token = ?, lease_until = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`)
        .run(resumed, resumed, now, options.workerId, leaseUntil, now, row.id);
      const claimed = this.requireJob(row.id);
      this.database.exec("COMMIT");
      return toJob(claimed);
    } catch (error) {
      if (this.database.inTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  releaseClaim(id: string, workerId: string): void {
    this.database.prepare("UPDATE jobs SET worker_token = NULL, lease_until = NULL WHERE id = ? AND worker_token = ?").run(id, workerId);
  }

  renewClaim(id: string, workerId: string, leaseMs: number, now: Date = new Date()): boolean {
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    const result = this.database.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ? AND worker_token = ? AND state IN ('acquiring','transcribing','analyzing','summarizing','publishing')`).run(leaseUntil, id, workerId);
    return result.changes === 1;
  }

  cancel(id: string): JobRecord { return this.transitionWithError(id, "cancelled", null); }

  markPublishingVerified(id: string): void { this.database.prepare("UPDATE jobs SET publishing_verified = 1, updated_at = ? WHERE id = ?").run(new Date().toISOString(), id); }

  putArtifact(jobId: string, kind: string, artifactPath: string, metadata: unknown): ArtifactRecord {
    const existing = this.getArtifact(jobId, kind); if (existing) return existing;
    const id = randomUUID(); const now = new Date().toISOString();
    this.database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, jobId, kind, artifactPath, JSON.stringify(metadata), now);
    return this.getArtifact(jobId, kind)!;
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
    const id = randomUUID();
    const now = new Date().toISOString();
    this.database
      .prepare("INSERT OR IGNORE INTO digests (id, digest_date, sent_at) VALUES (?, ?, ?)")
      .run(id, digestDate, now);
    return toDigest(
      this.database.prepare("SELECT * FROM digests WHERE digest_date = ?").get(digestDate) as DigestRow,
    );
  }

  private transitionWithError(id: string, to: JobState, errorJson: string | null): JobRecord {
    const run = this.database.transaction(() => {
      const current = this.requireJob(id);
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

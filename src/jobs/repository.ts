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
  createdAt: string;
  updatedAt: string;
}

export interface ListJobsOptions {
  state?: JobState;
  limit?: number;
}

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

    const rows = options.state
      ? (this.database
          .prepare("SELECT * FROM jobs WHERE state = ? ORDER BY created_at, rowid LIMIT ?")
          .all(options.state, limit) as JobRow[])
      : (this.database.prepare("SELECT * FROM jobs ORDER BY created_at, rowid LIMIT ?").all(limit) as JobRow[]);
    return rows.map(toJob);
  }

  transition(id: string, to: JobState): JobRecord {
    return this.transitionWithError(id, to, null);
  }

  fail(id: string, error: AppError): JobRecord {
    return this.transitionWithError(id, "failed", serializeError(error));
  }

  claimNext(): JobRecord | undefined {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.database
        .prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at, rowid LIMIT 1")
        .get() as JobRow | undefined;
      if (!row) {
        this.database.exec("COMMIT");
        return undefined;
      }

      assertTransition(row.state, "acquiring", row.checkpoint_state ?? undefined);
      const now = new Date().toISOString();
      this.database
        .prepare(
          `UPDATE jobs
           SET state = 'acquiring', checkpoint_state = 'acquiring', claimed_at = ?, error_json = NULL, updated_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(now, now, row.id);
      this.appendEvent(row.id, row.state, "acquiring", null, now);
      const claimed = this.requireJob(row.id);
      this.database.exec("COMMIT");
      return toJob(claimed);
    } catch (error) {
      if (this.database.inTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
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
           SET state = ?, checkpoint_state = ?, error_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(to, checkpoint, errorJson, now, id);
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

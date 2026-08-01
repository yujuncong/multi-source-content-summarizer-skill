import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import type {
  CollectionMember,
  CollectionState,
  ContentCollectionRequest,
  MissingSourcePolicy,
  SourceDescriptor,
  SourceDistillation,
  SourceSnapshot,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertCollectionTransition } from "./state-machine.js";

export interface CreateCollectionInput {
  collectionKey: string;
  request: ContentCollectionRequest;
  members: readonly CollectionMember[];
}

export interface CollectionRecord {
  id: string;
  collectionKey: string;
  request: ContentCollectionRequest;
  missingSourcePolicy: MissingSourcePolicy;
  state: CollectionState;
  checkpoint: CollectionState | null;
  error: unknown;
  claimedAt: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  failedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimedCollection extends CollectionRecord {
  claimToken: string;
}

export interface CollectionClaimOptions {
  workerId: string;
  leaseMs?: number;
  now?: Date;
}
export interface CollectionFailureOptions { maxAttempts: number; delayMs: number; now?: Date }

interface CollectionRow {
  id: string;
  collection_key: string;
  request_json: string;
  missing_source_policy: MissingSourcePolicy;
  state: CollectionState;
  checkpoint_state: CollectionState | null;
  error_json: string | null;
  claimed_at: string | null;
  attempts: number;
  next_attempt_at: string | null;
  failed_at: string | null;
  worker_token: string | null;
  worker_id: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  hash: string;
  source_job_id: string;
  source_json: string;
  version_hash: string;
  snapshot_json: string;
  created_at: string;
}

interface MemberRow {
  job_id: string;
  version_hash: string;
  snapshot_hash: string | null;
  source_json: string;
  missing_code: string | null;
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

function toPersistedRequest(request: ContentCollectionRequest): ContentCollectionRequest {
  const missingSourcePolicy = request.missingSourcePolicy ?? "continue-with-missing";
  return {
    title: request.title,
    summaryInstructions: request.summaryInstructions,
    obsidian: { project: request.obsidian.project, tags: [...request.obsidian.tags] },
    missingSourcePolicy,
    ...(request.candidateSkill ? { candidateSkill: { slug: request.candidateSkill.slug } } : {}),
  };
}

function toRecord(row: CollectionRow): CollectionRecord {
  return {
    id: row.id,
    collectionKey: row.collection_key,
    request: JSON.parse(row.request_json) as ContentCollectionRequest,
    missingSourcePolicy: row.missing_source_policy,
    state: row.state,
    checkpoint: row.checkpoint_state,
    error: row.error_json === null ? null : JSON.parse(row.error_json),
    claimedAt: row.claimed_at,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    failedAt: row.failed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSnapshot(row: SnapshotRow): SourceSnapshot {
  const persisted = JSON.parse(row.snapshot_json) as SourceSnapshot;
  return {
    ...persisted,
    hash: row.hash,
    sourceJobId: row.source_job_id,
    source: JSON.parse(row.source_json) as SourceDescriptor,
    versionHash: row.version_hash,
  };
}

function toMember(row: MemberRow): CollectionMember {
  const source = JSON.parse(row.source_json) as SourceDescriptor;
  if (row.snapshot_hash !== null) {
    return { status: "ready", jobId: row.job_id, source, versionHash: row.version_hash, snapshotHash: row.snapshot_hash };
  }
  if (row.missing_code === "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE") {
    return {
      status: "missing",
      jobId: row.job_id,
      source,
      versionHash: row.version_hash,
      missingCode: row.missing_code,
    };
  }
  throw new Error("Collection member has neither a source snapshot nor a supported missing-source code");
}

function serializeError(error: AppError): string {
  return JSON.stringify({ code: error.code, retryable: error.retryable, publicMessage: error.publicMessage });
}

function assertNonBlank(value: string, field: string): void {
  if (value.trim().length === 0) throw new RangeError(`${field} must not be empty`);
}

function sameCollectionInput(existing: CollectionRecord, request: ContentCollectionRequest, members: readonly CollectionMember[], actualMembers: readonly CollectionMember[]): boolean {
  return JSON.stringify(existing.request) === JSON.stringify(request)
    && JSON.stringify(actualMembers) === JSON.stringify(members);
}

export class CollectionRepository {
  constructor(private readonly database: Database.Database) {}

  putSnapshot(snapshot: SourceSnapshot): SourceSnapshot {
    assertNonBlank(snapshot.hash, "snapshot hash");
    assertNonBlank(snapshot.sourceJobId, "source job id");
    assertNonBlank(snapshot.versionHash, "source version hash");
    const persisted: SourceSnapshot = { ...snapshot, source: toPersistedSource(snapshot.source) };
    const serialized = JSON.stringify(persisted);
    const run = this.database.transaction(() => {
      const byHash = this.database.prepare("SELECT * FROM source_snapshots WHERE hash = ?").get(snapshot.hash) as SnapshotRow | undefined;
      if (byHash) {
        if (byHash.source_job_id !== snapshot.sourceJobId || byHash.version_hash !== snapshot.versionHash || byHash.snapshot_json !== serialized) {
          throw new AppError({ code: "SOURCE_SNAPSHOT_HASH_CONFLICT", retryable: false, publicMessage: "Source snapshot hash already refers to different evidence" });
        }
        return toSnapshot(byHash);
      }
      const byJob = this.database.prepare("SELECT * FROM source_snapshots WHERE source_job_id = ?").get(snapshot.sourceJobId) as SnapshotRow | undefined;
      if (byJob) {
        throw new AppError({ code: "SOURCE_SNAPSHOT_JOB_CONFLICT", retryable: false, publicMessage: "A source job already has an immutable snapshot" });
      }
      this.database.prepare(`INSERT INTO source_snapshots (hash, source_job_id, source_json, version_hash, snapshot_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(persisted.hash, persisted.sourceJobId, JSON.stringify(persisted.source), persisted.versionHash, serialized, persisted.capturedAt);
      return this.requireSnapshot(persisted.hash);
    });
    return run();
  }

  getSnapshot(hash: string): SourceSnapshot | undefined {
    const row = this.database.prepare("SELECT * FROM source_snapshots WHERE hash = ?").get(hash) as SnapshotRow | undefined;
    return row ? toSnapshot(row) : undefined;
  }

  getSnapshotForJob(sourceJobId: string): SourceSnapshot | undefined {
    const row = this.database.prepare("SELECT * FROM source_snapshots WHERE source_job_id = ?").get(sourceJobId) as SnapshotRow | undefined;
    return row ? toSnapshot(row) : undefined;
  }

  create(input: CreateCollectionInput): CollectionRecord {
    assertNonBlank(input.collectionKey, "collection key");
    assertNonBlank(input.request.title, "collection title");
    assertNonBlank(input.request.summaryInstructions, "collection summary instructions");
    const request = toPersistedRequest(input.request);
    const members = input.members.map((member) => this.toPersistedMember(member));
    if (members.length === 0 || !members.some((member) => member.status === "ready")) {
      throw new AppError({ code: "COLLECTION_NO_USABLE_SOURCES", retryable: false, publicMessage: "A collection needs at least one source snapshot" });
    }
    if (new Set(members.map((member) => member.jobId)).size !== members.length) {
      throw new AppError({ code: "COLLECTION_MEMBER_DUPLICATE", retryable: false, publicMessage: "A collection cannot include the same source job twice" });
    }
    if (request.missingSourcePolicy === "fail-fast" && members.some((member) => member.status === "missing")) {
      throw new AppError({ code: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE", retryable: false, publicMessage: "All selected sources need snapshots under fail-fast policy" });
    }

    const run = this.database.transaction(() => {
      const existing = this.database.prepare("SELECT * FROM collections WHERE collection_key = ?").get(input.collectionKey) as CollectionRow | undefined;
      if (existing) {
        const existingMembers = this.listMembers(existing.id);
        if (!sameCollectionInput(toRecord(existing), request, members, existingMembers)) {
          throw new AppError({ code: "COLLECTION_KEY_CONFLICT", retryable: false, publicMessage: "Collection key already refers to different input" });
        }
        return toRecord(existing);
      }

      for (const member of members) {
        this.requireJob(member.jobId);
        if (member.status === "ready") {
          const snapshot = this.requireSnapshot(member.snapshotHash);
          if (snapshot.sourceJobId !== member.jobId || snapshot.versionHash !== member.versionHash) {
            throw new AppError({ code: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE", retryable: false, publicMessage: "Source snapshot does not match the selected job version" });
          }
        }
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      this.database.prepare(`INSERT INTO collections
        (id, collection_key, request_json, missing_source_policy, state, checkpoint_state, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?)`)
        .run(id, input.collectionKey, JSON.stringify(request), request.missingSourcePolicy, now, now);
      const insertMember = this.database.prepare(`INSERT INTO collection_members
        (collection_id, ordinal, job_id, version_hash, snapshot_hash, source_json, missing_code)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      members.forEach((member, ordinal) => {
        insertMember.run(
          id,
          ordinal,
          member.jobId,
          member.versionHash,
          member.status === "ready" ? member.snapshotHash : null,
          JSON.stringify(member.source),
          member.status === "missing" ? member.missingCode : null,
        );
      });
      return toRecord(this.requireCollection(id));
    });
    return run();
  }

  get(id: string): CollectionRecord | undefined {
    const row = this.database.prepare("SELECT * FROM collections WHERE id = ?").get(id) as CollectionRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  list(input: { state?: CollectionState; limit: number; offset: number }): CollectionRecord[] {
    const rows = input.state
      ? this.database.prepare("SELECT * FROM collections WHERE state = ? ORDER BY created_at, rowid LIMIT ? OFFSET ?").all(input.state, input.limit, input.offset) as CollectionRow[]
      : this.database.prepare("SELECT * FROM collections ORDER BY created_at, rowid LIMIT ? OFFSET ?").all(input.limit, input.offset) as CollectionRow[];
    return rows.map(toRecord);
  }

  listMembers(collectionId: string): CollectionMember[] {
    const rows = this.database.prepare(`SELECT job_id, version_hash, snapshot_hash, source_json, missing_code
      FROM collection_members WHERE collection_id = ? ORDER BY ordinal`).all(collectionId) as MemberRow[];
    return rows.map(toMember);
  }

  claimNext(options: CollectionClaimOptions): ClaimedCollection | undefined {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const nowDate = options.now ?? new Date();
      const now = nowDate.toISOString();
      const leaseUntil = new Date(nowDate.getTime() + (options.leaseMs ?? 60_000)).toISOString();
      const row = this.database.prepare(`SELECT * FROM collections WHERE
        state = 'queued'
        OR (state IN ('distilling', 'synthesizing', 'publishing') AND (lease_until IS NULL OR lease_until <= ?))
        OR (state = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
        ORDER BY created_at, rowid LIMIT 1`).get(now, now) as CollectionRow | undefined;
      if (!row) {
        this.database.exec("COMMIT");
        return undefined;
      }
      const nextState = row.state === "queued" || row.state === "failed" ? "distilling" : row.state;
      if (row.state === "queued" || row.state === "failed") {
        assertCollectionTransition(row.state, nextState);
        this.appendEvent(row.id, row.state, nextState, null, now);
      }
      const claimToken = randomUUID();
      this.database.prepare(`UPDATE collections SET state = ?, checkpoint_state = ?, error_json = NULL, claimed_at = ?, next_attempt_at = NULL,
        attempts = attempts + 1, worker_token = ?, worker_id = ?, lease_until = ?, updated_at = ? WHERE id = ?`)
        .run(nextState, nextState, now, claimToken, options.workerId, leaseUntil, now, row.id);
      const claimed = this.requireCollection(row.id);
      this.database.exec("COMMIT");
      return { ...toRecord(claimed), claimToken };
    } catch (error) {
      if (this.database.inTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  renewClaim(id: string, claimToken: string, leaseMs: number, now: Date = new Date()): boolean {
    const current = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    return this.database.prepare(`UPDATE collections SET lease_until = ? WHERE id = ? AND worker_token = ? AND lease_until > ?
      AND state IN ('distilling', 'synthesizing', 'publishing')`).run(leaseUntil, id, claimToken, current).changes === 1;
  }

  releaseClaim(id: string, claimToken: string): void {
    this.database.prepare("UPDATE collections SET worker_token = NULL, worker_id = NULL, lease_until = NULL WHERE id = ? AND worker_token = ?")
      .run(id, claimToken);
  }

  assertOwnership(id: string, claimToken: string, now: Date = new Date()): void {
    const owned = this.database.prepare(`SELECT 1 FROM collections WHERE id = ? AND worker_token = ? AND lease_until > ?
      AND state IN ('distilling', 'synthesizing', 'publishing')`).get(id, claimToken, now.toISOString());
    if (!owned) throw new AppError({ code: "COLLECTION_LEASE_LOST", retryable: true, publicMessage: "Collection ownership was lost" });
  }

  transitionOwned(id: string, claimToken: string, to: CollectionState, now: Date = new Date()): CollectionRecord {
    const run = this.database.transaction(() => {
      this.assertOwnership(id, claimToken, now);
      const current = this.requireCollection(id);
      assertCollectionTransition(current.state, to);
      const timestamp = now.toISOString();
      const terminal = to === "completed" || to === "failed" || to === "cancelled";
      const changed = this.database.prepare(`UPDATE collections SET state = ?, checkpoint_state = ?, error_json = NULL,
        worker_token = CASE WHEN ? THEN NULL ELSE worker_token END,
        worker_id = CASE WHEN ? THEN NULL ELSE worker_id END,
        lease_until = CASE WHEN ? THEN NULL ELSE lease_until END,
        updated_at = ? WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = ?`)
        .run(to, to, terminal ? 1 : 0, terminal ? 1 : 0, terminal ? 1 : 0, timestamp, id, claimToken, timestamp, current.state);
      if (changed.changes !== 1) throw new AppError({ code: "COLLECTION_LEASE_LOST", retryable: true, publicMessage: "Collection ownership was lost" });
      this.appendEvent(id, current.state, to, null, timestamp);
      return this.requireCollection(id);
    });
    return toRecord(run());
  }

  recordFailureOwned(id: string, claimToken: string, error: AppError, options: CollectionFailureOptions): CollectionRecord {
    const run = this.database.transaction(() => {
      const now = options.now ?? new Date();
      this.assertOwnership(id, claimToken, now);
      const current = this.requireCollection(id);
      assertCollectionTransition(current.state, "failed");
      const timestamp = now.toISOString();
      const serialized = serializeError(error);
      const retryable = error.retryable && current.attempts < options.maxAttempts;
      const nextAttemptAt = retryable ? new Date(now.getTime() + Math.max(1, options.delayMs)).toISOString() : null;
      const changed = this.database.prepare(`UPDATE collections SET state = 'failed', checkpoint_state = ?, error_json = ?, next_attempt_at = ?, failed_at = ?,
        worker_token = NULL, worker_id = NULL, lease_until = NULL, updated_at = ?
        WHERE id = ? AND worker_token = ? AND lease_until > ? AND state = ?`)
        .run(current.state, serialized, nextAttemptAt, timestamp, timestamp, id, claimToken, timestamp, current.state);
      if (changed.changes !== 1) throw new AppError({ code: "COLLECTION_LEASE_LOST", retryable: true, publicMessage: "Collection ownership was lost" });
      this.appendEvent(id, current.state, "failed", serialized, timestamp);
      return this.requireCollection(id);
    });
    return toRecord(run());
  }

  putStageOwned(id: string, claimToken: string, stage: string, payload: Record<string, unknown>, now: Date = new Date()): void {
    assertNonBlank(stage, "collection stage");
    const run = this.database.transaction(() => {
      this.assertOwnership(id, claimToken, now);
      const timestamp = now.toISOString();
      this.database.prepare(`INSERT INTO collection_stages (collection_id, stage, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(collection_id, stage) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`)
        .run(id, stage, JSON.stringify(payload), timestamp, timestamp);
    });
    run();
  }

  getStage(collectionId: string, stage: string): Record<string, unknown> | undefined {
    const row = this.database.prepare("SELECT payload_json FROM collection_stages WHERE collection_id = ? AND stage = ?")
      .get(collectionId, stage) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as Record<string, unknown> : undefined;
  }

  putDistillationOwned(collectionId: string, claimToken: string, distillation: SourceDistillation, now: Date = new Date()): SourceDistillation {
    assertNonBlank(distillation.cacheKey, "distillation cache key");
    const run = this.database.transaction(() => {
      this.assertOwnership(collectionId, claimToken, now);
      const member = this.database.prepare(`SELECT 1 FROM collection_members WHERE collection_id = ? AND job_id = ? AND snapshot_hash = ?`)
        .get(collectionId, distillation.sourceJobId, distillation.snapshotHash);
      if (!member) throw new AppError({ code: "COLLECTION_DISTILLATION_SOURCE_INVALID", retryable: false, publicMessage: "Distillation source is not a ready collection member" });
      const existing = this.database.prepare("SELECT payload_json FROM source_distillations WHERE cache_key = ?").get(distillation.cacheKey) as { payload_json: string } | undefined;
      const serialized = JSON.stringify(distillation);
      if (existing) {
        if (existing.payload_json !== serialized) throw new AppError({ code: "DISTILLATION_CACHE_CONFLICT", retryable: false, publicMessage: "Distillation cache key already refers to different output" });
        return JSON.parse(existing.payload_json) as SourceDistillation;
      }
      this.database.prepare(`INSERT INTO source_distillations (cache_key, source_snapshot_hash, source_job_id, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(distillation.cacheKey, distillation.snapshotHash, distillation.sourceJobId, serialized, now.toISOString());
      return distillation;
    });
    return run();
  }

  getDistillation(cacheKey: string): SourceDistillation | undefined {
    const row = this.database.prepare("SELECT payload_json FROM source_distillations WHERE cache_key = ?").get(cacheKey) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as SourceDistillation : undefined;
  }

  private toPersistedMember(member: CollectionMember): CollectionMember {
    const source = toPersistedSource(member.source);
    return member.status === "ready"
      ? { ...member, source }
      : { ...member, source };
  }

  private requireSnapshot(hash: string): SourceSnapshot {
    const snapshot = this.getSnapshot(hash);
    if (!snapshot) throw new AppError({ code: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE", retryable: false, publicMessage: "Source snapshot is unavailable" });
    return snapshot;
  }

  private requireCollection(id: string): CollectionRow {
    const row = this.database.prepare("SELECT * FROM collections WHERE id = ?").get(id) as CollectionRow | undefined;
    if (!row) throw new AppError({ code: "COLLECTION_NOT_FOUND", retryable: false, publicMessage: "Collection was not found" });
    return row;
  }

  private requireJob(id: string): void {
    const row = this.database.prepare("SELECT 1 FROM jobs WHERE id = ?").get(id);
    if (!row) throw new AppError({ code: "JOB_NOT_FOUND", retryable: false, publicMessage: "Source job was not found" });
  }

  private appendEvent(collectionId: string, from: CollectionState, to: CollectionState, errorJson: string | null, createdAt: string): void {
    this.database.prepare(`INSERT INTO collection_events (collection_id, from_state, to_state, error_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(collectionId, from, to, errorJson, createdAt);
  }
}

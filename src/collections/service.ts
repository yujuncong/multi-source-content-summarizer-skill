import { createHash } from "node:crypto";

import type { CollectionMember, CollectionState, ContentCollectionRequest } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { JobRepository } from "../jobs/repository.js";
import { CollectionRepository, type CollectionRecord } from "./repository.js";

export interface PublicCollection {
  id: string;
  state: CollectionState;
  checkpoint: CollectionState | null;
  request: ContentCollectionRequest;
  members: CollectionMember[];
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  error: { code: string; retryable: boolean; message: string } | null;
}

function digest(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }

export class CollectionService {
  constructor(private readonly collections: CollectionRepository, private readonly jobs: JobRepository) {}

  create(jobIds: readonly string[], request: ContentCollectionRequest): PublicCollection {
    if (!jobIds.length || new Set(jobIds).size !== jobIds.length) throw new AppError({ code: "COLLECTION_INPUT_INVALID", retryable: false, publicMessage: "Collection needs unique completed source job IDs" });
    const members: CollectionMember[] = jobIds.map((jobId) => {
      const job = this.jobs.get(jobId);
      if (!job || job.state !== "completed" || !job.publishingVerified) throw new AppError({ code: "COLLECTION_JOB_NOT_COMPLETED", retryable: false, publicMessage: "Every selected source job must be completed and published" });
      const snapshot = this.collections.getSnapshotForJob(jobId);
      return snapshot
        ? { status: "ready", jobId, source: job.source, versionHash: job.versionHash, snapshotHash: snapshot.hash }
        : { status: "missing", jobId, source: job.source, versionHash: job.versionHash, missingCode: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE" };
    });
    const collectionKey = digest({ request, members: members.map((member) => member.status === "ready" ? [member.jobId, member.versionHash, member.snapshotHash] : [member.jobId, member.versionHash, member.missingCode]) });
    return this.public(this.collections.create({ collectionKey, request, members }));
  }

  get(id: string): PublicCollection {
    const record = this.collections.get(id);
    if (!record) throw new AppError({ code: "COLLECTION_NOT_FOUND", retryable: false, publicMessage: "Collection was not found" });
    return this.public(record);
  }

  list(input: { state?: CollectionState; limit: number; offset: number }): { collections: PublicCollection[]; nextCursor: string | null } {
    const rows = this.collections.list({ state: input.state, limit: input.limit + 1, offset: input.offset });
    const more = rows.length > input.limit;
    return { collections: rows.slice(0, input.limit).map((record) => this.public(record)), nextCursor: more ? String(input.offset + input.limit) : null };
  }

  private public(record: CollectionRecord): PublicCollection {
    const saved = record.error as { code?: unknown; retryable?: unknown; publicMessage?: unknown } | null;
    const error = saved && typeof saved.code === "string" && typeof saved.retryable === "boolean" && typeof saved.publicMessage === "string"
      ? { code: saved.code, retryable: saved.retryable, message: saved.publicMessage }
      : null;
    return { id: record.id, state: record.state, checkpoint: record.checkpoint, request: record.request, members: this.collections.listMembers(record.id), attempts: record.attempts, nextAttemptAt: record.nextAttemptAt, createdAt: record.createdAt, updatedAt: record.updatedAt, error };
  }
}

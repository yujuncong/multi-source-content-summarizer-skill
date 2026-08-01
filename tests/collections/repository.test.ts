import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/db/database.js";
import type {
  ContentCollectionRequest,
  SourceDescriptor,
  SourceSnapshot,
} from "../../src/domain/contracts.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { CollectionRepository } from "../../src/collections/repository.js";
import { AppError } from "../../src/domain/errors.js";

const databases: Database.Database[] = [];
const directories: string[] = [];

const source: SourceDescriptor = {
  kind: "web",
  contentId: "example",
  title: "Example source",
  canonicalUrl: "https://example.com/article",
  canProcess: true,
  media: "text",
};

const request: ContentCollectionRequest = {
  title: "Example collection",
  summaryInstructions: "Compare the source material.",
  obsidian: { project: "Inbox", tags: ["research"] },
};

function createRepositories(): { jobs: JobRepository; collections: CollectionRepository } {
  const directory = mkdtempSync(join(tmpdir(), "mscs-collections-"));
  directories.push(directory);
  const database = openDatabase(join(directory, "collections.sqlite"));
  databases.push(database);
  return { jobs: new JobRepository(database), collections: new CollectionRepository(database) };
}

function snapshotFor(jobId: string, hash = "snapshot-1"): SourceSnapshot {
  return {
    hash,
    sourceJobId: jobId,
    source,
    versionHash: "version-1",
    capturedAt: "2026-08-02T00:00:00.000Z",
    transcript: [],
    frames: [],
    evidence: { sourceId: jobId, items: [], degraded: [] },
    sourceText: "Source material",
    processingNotes: [],
  };
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("CollectionRepository", () => {
  it("persists snapshots, explicit missing members, and collection stages", () => {
    const { jobs, collections } = createRepositories();
    const readyJob = jobs.create({ sourceKey: "web:ready", source, versionHash: "version-1" });
    const missingJob = jobs.create({ sourceKey: "web:missing", source: { ...source, contentId: "missing" }, versionHash: "version-2" });
    const snapshot = collections.putSnapshot(snapshotFor(readyJob.id));

    const collection = collections.create({
      collectionKey: "collection:key",
      request,
      members: [
        { status: "ready", jobId: readyJob.id, source, versionHash: "version-1", snapshotHash: snapshot.hash },
        {
          status: "missing",
          jobId: missingJob.id,
          source: { ...source, contentId: "missing" },
          versionHash: "version-2",
          missingCode: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE",
        },
      ],
    });

    expect(collection.state).toBe("queued");
    expect(collections.getSnapshot(snapshot.hash)).toEqual(snapshot);
    expect(collections.listMembers(collection.id)).toEqual([
      { status: "ready", jobId: readyJob.id, source, versionHash: "version-1", snapshotHash: snapshot.hash },
      {
        status: "missing",
        jobId: missingJob.id,
        source: { ...source, contentId: "missing" },
        versionHash: "version-2",
        missingCode: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE",
      },
    ]);

    const now = new Date("2026-08-02T00:01:00.000Z");
    const claim = collections.claimNext({ workerId: "worker-a", now });
    expect(claim).toMatchObject({ id: collection.id, state: "distilling" });
    collections.putStageOwned(collection.id, claim!.claimToken, "distillation", { sourceCount: 1 }, now);
    expect(collections.getStage(collection.id, "distillation")).toEqual({ sourceCount: 1 });
    collections.putDistillationOwned(
      collection.id,
      claim!.claimToken,
      { cacheKey: "distillation:1", sourceJobId: readyJob.id, snapshotHash: snapshot.hash, claims: [], processingNotes: [] },
      now,
    );
    expect(collections.getDistillation("distillation:1")).toMatchObject({ sourceJobId: readyJob.id, snapshotHash: snapshot.hash });
  });

  it("allows exactly one active lease and reclaims expired work", () => {
    const { jobs, collections } = createRepositories();
    const job = jobs.create({ sourceKey: "web:leased", source, versionHash: "version-1" });
    const snapshot = collections.putSnapshot(snapshotFor(job.id));
    const collection = collections.create({
      collectionKey: "collection:leased",
      request,
      members: [{ status: "ready", jobId: job.id, source, versionHash: "version-1", snapshotHash: snapshot.hash }],
    });
    const now = new Date("2026-08-02T01:00:00.000Z");

    const first = collections.claimNext({ workerId: "worker-a", now, leaseMs: 1_000 });
    expect(collections.claimNext({ workerId: "worker-b", now })).toBeUndefined();
    const second = collections.claimNext({ workerId: "worker-b", now: new Date(now.getTime() + 1_001) });

    expect(first?.id).toBe(collection.id);
    expect(second?.id).toBe(collection.id);
    expect(second?.claimToken).not.toBe(first?.claimToken);
  });

  it("retries a retryable failure from durable distillation checkpoints", () => {
    const { jobs, collections } = createRepositories();
    const job = jobs.create({ sourceKey: "web:retry", source, versionHash: "version-1" });
    const snapshot = collections.putSnapshot(snapshotFor(job.id));
    collections.create({
      collectionKey: "collection:retry",
      request,
      members: [{ status: "ready", jobId: job.id, source, versionHash: "version-1", snapshotHash: snapshot.hash }],
    });
    const now = new Date("2026-08-02T02:00:00.000Z");
    const claim = collections.claimNext({ workerId: "worker-a", now })!;

    const failed = collections.recordFailureOwned(
      claim.id,
      claim.claimToken,
      new AppError({ code: "AI_TEMPORARY_FAILURE", retryable: true, publicMessage: "AI provider is temporarily unavailable" }),
      { maxAttempts: 2, delayMs: 1_000, now },
    );

    expect(failed).toMatchObject({ state: "failed", nextAttemptAt: "2026-08-02T02:00:01.000Z" });
    expect(collections.claimNext({ workerId: "too-early", now })).toBeUndefined();
    expect(collections.claimNext({ workerId: "retry", now: new Date("2026-08-02T02:00:01.000Z") }))
      .toMatchObject({ id: claim.id, state: "distilling" });
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CollectionRepository } from "../../src/collections/repository.js";
import { CollectionWorker } from "../../src/collections/worker.js";
import { openDatabase } from "../../src/db/database.js";
import type { CollectionSynthesis, SourceSnapshot } from "../../src/domain/contracts.js";
import { JobRepository } from "../../src/jobs/repository.js";

const databases: Database.Database[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("CollectionWorker", () => {
  it("durably distills, synthesizes, and publishes a collection", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mscs-collection-worker-"));
    directories.push(directory);
    const database = openDatabase(join(directory, "collections.sqlite"));
    databases.push(database);
    const jobs = new JobRepository(database);
    const repository = new CollectionRepository(database);
    const source = { kind: "web" as const, contentId: "example", title: "Example", canProcess: true, media: "text" as const };
    const job = jobs.create({ sourceKey: "web:example", source, versionHash: "version-1" });
    const evidenceId = `ev_${"a".repeat(32)}`;
    const snapshot: SourceSnapshot = {
      hash: "snapshot-1", sourceJobId: job.id, source, versionHash: "version-1", capturedAt: "2026-08-02T00:00:00.000Z",
      transcript: [], frames: [], processingNotes: [], evidence: { sourceId: "web:example", items: [{
        id: evidenceId, sourceId: "web:example", kind: "web-text", text: "Test assumptions.",
        locator: { type: "platform", contentId: "example", itemId: "text-1" }, provenance: "platform", contentHash: "hash",
      }], degraded: [] },
    };
    repository.putSnapshot(snapshot);
    const collection = repository.create({
      collectionKey: "collection:key",
      request: { title: "Collection", summaryInstructions: "Compare", obsidian: { project: "Inbox", tags: [] } },
      members: [{ status: "ready", jobId: job.id, source, versionHash: "version-1", snapshotHash: snapshot.hash }],
    });
    const distill = vi.fn(async () => ({
      cacheKey: "cache-1", sourceJobId: job.id, snapshotHash: snapshot.hash,
      claims: [{ id: "claim-1", topic: "Validation", kind: "recommendation" as const, statement: "Test assumptions.", evidence: [{ sourceJobId: job.id, snapshotHash: snapshot.hash, evidenceId }] }],
      processingNotes: [],
    }));
    Object.assign(distill, { cacheKeyFor: () => "cache-1" });
    const synthesis: CollectionSynthesis = {
      abstract: "Test assumptions.", abstractEvidence: [{ sourceJobId: job.id, snapshotHash: snapshot.hash, evidenceId }],
      agreements: [], conflicts: [], sections: [], cards: [], processingNotes: [],
    };
    const synthesize = vi.fn(async () => synthesis);
    const publish = vi.fn(async () => ({ collectionNote: "Collection.md", cards: [], retainedAttachments: [], verified: true }));
    const worker = new CollectionWorker({
      repository,
      distiller: { distill, cacheKeyFor: () => "cache-1" },
      synthesizer: { synthesize },
      output: { publish },
      workerId: "collection-worker",
    });

    await expect(worker.runOnce(new AbortController().signal)).resolves.toMatchObject({ id: collection.id, state: "completed" });

    expect(distill).toHaveBeenCalledOnce();
    expect(synthesize).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(repository.get(collection.id)).toMatchObject({ state: "completed" });
    expect(repository.getStage(collection.id, "distillations")).toBeDefined();
    expect(repository.getStage(collection.id, "synthesis")).toBeDefined();
    expect(repository.getStage(collection.id, "publish_receipt")).toBeDefined();
  });
});

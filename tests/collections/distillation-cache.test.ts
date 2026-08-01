import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CachedSourceDistiller, OpenAiSourceDistiller } from "../../src/collections/distiller.js";
import { CollectionRepository } from "../../src/collections/repository.js";
import { openDatabase } from "../../src/db/database.js";
import type { SourceSnapshot } from "../../src/domain/contracts.js";
import { JobRepository } from "../../src/jobs/repository.js";

const databases: Database.Database[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("CachedSourceDistiller", () => {
  it("reuses a durable distillation when snapshot and normalized instructions match", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mscs-distillation-cache-"));
    directories.push(directory);
    const database = openDatabase(join(directory, "collections.sqlite"));
    databases.push(database);
    const jobs = new JobRepository(database);
    const repository = new CollectionRepository(database);
    const source = { kind: "web" as const, contentId: "example", title: "Example", canProcess: true, media: "text" as const };
    const job = jobs.create({ sourceKey: "web:example", source, versionHash: "version-1" });
    const snapshot: SourceSnapshot = {
      hash: "sha256:snapshot", sourceJobId: job.id, source, versionHash: "version-1", capturedAt: "2026-08-02T00:00:00.000Z",
      transcript: [], frames: [], processingNotes: [],
      evidence: { sourceId: "web:example", items: [{
        id: `ev_${"a".repeat(32)}`, sourceId: "web:example", kind: "web-text", text: "Test assumptions.",
        locator: { type: "platform", contentId: "example", itemId: "text-1" }, provenance: "platform", contentHash: "hash",
      }], degraded: [] },
    };
    repository.putSnapshot(snapshot);
    const collection = repository.create({
      collectionKey: "collection:key",
      request: { title: "Collection", summaryInstructions: "compare", obsidian: { project: "Inbox", tags: [] } },
      members: [{ status: "ready", jobId: job.id, source, versionHash: "version-1", snapshotHash: snapshot.hash }],
    });
    const claim = repository.claimNext({ workerId: "cache-worker" })!;
    const create = vi.fn(async () => ({ output_text: JSON.stringify({ claims: [{
      topic: "Validation", kind: "recommendation", statement: "Test assumptions.", evidenceIds: [`ev_${"a".repeat(32)}`],
    }] }) }));
    const inner = new OpenAiSourceDistiller({ client: { responses: { create } }, model: "summary-model", providerFingerprint: "openai:summary-model" });
    const distiller = new CachedSourceDistiller({ repository, collectionId: collection.id, claimToken: claim.claimToken, inner });
    const signal = new AbortController().signal;

    await distiller.distill({ snapshot, instructions: "  compare  ", signal });
    await distiller.distill({ snapshot, instructions: "compare", signal });

    expect(create).toHaveBeenCalledOnce();
  });
});

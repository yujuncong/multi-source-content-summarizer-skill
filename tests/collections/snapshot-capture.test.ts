import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { CollectionRepository } from "../../src/collections/repository.js";
import { openDatabase } from "../../src/db/database.js";
import type { EvidenceBundle, SourceDescriptor, SummaryResult } from "../../src/domain/contracts.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { JobWorker, type WorkerPipeline } from "../../src/jobs/worker.js";

const databases: Database.Database[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("source snapshot capture", () => {
  it("persists immutable evidence before temporary files are cleaned up", async () => {
    const root = mkdtempSync(join(tmpdir(), "mscs-snapshot-capture-"));
    directories.push(root);
    const cacheRoot = join(root, "cache");
    mkdirSync(cacheRoot, { recursive: true });
    const database = openDatabase(join(root, "jobs.sqlite"));
    databases.push(database);
    const jobs = new JobRepository(database);
    const collections = new CollectionRepository(database);
    const source: SourceDescriptor = { kind: "web", contentId: "example", title: "Example", canProcess: true, media: "text" };
    const job = jobs.create({ sourceKey: "web:example:v1", source, versionHash: "version-1" });
    const summary: SummaryResult = {
      abstract: "Summary",
      abstractEvidence: [{ evidenceId: `ev_${"a".repeat(32)}`, sourceQuote: "Source text" }],
      sections: [],
      cards: [],
    };
    const evidence: EvidenceBundle = {
      sourceId: "web:example@hash:version-1",
      items: [{
        id: `ev_${"a".repeat(32)}`,
        sourceId: "web:example@hash:version-1",
        kind: "web-text",
        text: "Source text",
        locator: { type: "platform", contentId: "example", itemId: "text-1" },
        provenance: "platform",
        contentHash: "hash",
      }],
      degraded: [],
    };
    let cleanupObservedSnapshot = false;
    const pipeline: WorkerPipeline = {
      acquire: async ({ targetDir }) => {
        const file = join(targetDir, "source.txt");
        writeFileSync(file, "Source text");
        return { descriptor: source, files: [file], text: "Source text" };
      },
      transcribe: async () => ({ transcript: [], files: [] }),
      analyze: async () => ({ frames: [], files: [] }),
      summarize: async () => ({ summary, evidence, sourceText: "Source text" }),
      publish: async () => ({ sourceNote: "Example.md", cards: [], retainedAttachments: [], verified: true }),
      cleanup: async () => {
        const snapshot = collections.getSnapshotForJob(job.id);
        cleanupObservedSnapshot = snapshot !== undefined;
      },
    };
    const worker = new JobWorker({
      repository: jobs,
      snapshotRepository: collections,
      cacheRoot,
      pipeline,
      workerId: "snapshot-worker",
    });

    await worker.runOnce(new AbortController().signal);

    const snapshot = collections.getSnapshotForJob(job.id);
    expect(cleanupObservedSnapshot).toBe(true);
    expect(snapshot).toMatchObject({
      sourceJobId: job.id,
      versionHash: "version-1",
      sourceText: "Source text",
      transcript: [],
      evidence,
    });
    expect(snapshot?.frames).toEqual([]);
  });
});

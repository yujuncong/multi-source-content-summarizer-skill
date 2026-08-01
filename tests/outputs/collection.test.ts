import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCollectionOutputAdapter } from "../../src/outputs/collection.js";
import type { CollectionMember, CollectionSynthesis, SourceSnapshot } from "../../src/domain/contracts.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function snapshot(jobId: string, evidenceId: string): SourceSnapshot {
  return {
    hash: `snapshot-${jobId}`, sourceJobId: jobId,
    source: { kind: "web", contentId: jobId, title: `Source ${jobId}`, canProcess: true, media: "text" },
    versionHash: `version-${jobId}`, capturedAt: "2026-08-02T00:00:00.000Z", transcript: [], frames: [], processingNotes: [],
    evidence: { sourceId: jobId, items: [{
      id: evidenceId, sourceId: jobId, kind: "web-text", text: `Evidence from ${jobId}`,
      locator: { type: "platform", contentId: jobId, itemId: "text-1" }, provenance: "platform", contentHash: `hash-${jobId}`,
    }], degraded: [] },
  };
}

describe("CollectionOutputAdapter", () => {
  it("writes source coverage, parallel conflicts, and bidirectional knowledge cards", async () => {
    const root = mkdtempSync(join(tmpdir(), "mscs-collection-output-"));
    directories.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const left = snapshot("job-a", `ev_${"a".repeat(32)}`);
    const right = snapshot("job-b", `ev_${"b".repeat(32)}`);
    const members: CollectionMember[] = [
      { status: "ready", jobId: "job-a", source: left.source, versionHash: left.versionHash, snapshotHash: left.hash },
      { status: "ready", jobId: "job-b", source: right.source, versionHash: right.versionHash, snapshotHash: right.hash },
    ];
    const synthesis: CollectionSynthesis = {
      abstract: "The sources disagree.", abstractEvidence: [{ sourceJobId: "job-a", snapshotHash: left.hash, evidenceId: `ev_${"a".repeat(32)}` }],
      agreements: [],
      conflicts: [{ topic: "Batching", positions: [
        { sourceJobId: "job-a", statement: "Use small batches.", evidence: [{ sourceJobId: "job-a", snapshotHash: left.hash, evidenceId: `ev_${"a".repeat(32)}` }] },
        { sourceJobId: "job-b", statement: "Never use small batches.", evidence: [{ sourceJobId: "job-b", snapshotHash: right.hash, evidenceId: `ev_${"b".repeat(32)}` }] },
      ] }],
      sections: [],
      cards: [{ slug: "batching", title: "Batching", summary: "Decision context", body: "Sources disagree.", links: [], provenance: "ambiguous", evidence: [{ sourceJobId: "job-a", snapshotHash: left.hash, evidenceId: `ev_${"a".repeat(32)}` }] }],
      processingNotes: [],
    };
    const adapter = createCollectionOutputAdapter({ vaultPath: vault, staging: true });

    const receipt = await adapter.publish({
      collectionId: "collection-1",
      request: { title: "Batching review", summaryInstructions: "Compare", obsidian: { project: "Inbox", tags: ["research"] } },
      members,
      snapshots: [left, right],
      synthesis,
      signal: new AbortController().signal,
    });

    const note = readFileSync(receipt.collectionNote, "utf8");
    expect(note).toContain("## 来源覆盖");
    expect(note).toContain("## 存在分歧的观点");
    expect(note).toContain("job-a");
    expect(note).not.toContain(root);
    expect(readFileSync(receipt.cards[0]!, "utf8")).toContain("[[Collections/");
  });

  it("rejects a collection citation whose snapshot belongs to another member", async () => {
    const root = mkdtempSync(join(tmpdir(), "mscs-collection-output-"));
    directories.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const left = snapshot("job-a", `ev_${"a".repeat(32)}`);
    const right = snapshot("job-b", `ev_${"b".repeat(32)}`);
    const adapter = createCollectionOutputAdapter({ vaultPath: vault });
    const synthesis: CollectionSynthesis = { abstract: "Bad", abstractEvidence: [{ sourceJobId: "job-a", snapshotHash: right.hash, evidenceId: `ev_${"b".repeat(32)}` }], agreements: [], conflicts: [], sections: [], cards: [], processingNotes: [] };

    await expect(adapter.publish({
      collectionId: "collection-2", request: { title: "Bad", summaryInstructions: "Compare", obsidian: { project: "Inbox", tags: [] } },
      members: [{ status: "ready", jobId: "job-a", source: left.source, versionHash: left.versionHash, snapshotHash: left.hash }],
      snapshots: [left, right], synthesis, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "COLLECTION_EVIDENCE_INVALID" });
  });
});

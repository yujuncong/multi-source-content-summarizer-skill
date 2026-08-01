import { describe, expect, it, vi } from "vitest";

import { OpenAiCollectionSynthesizer } from "../../src/collections/collection-synthesizer.js";
import type { SourceDistillation, SourceSnapshot } from "../../src/domain/contracts.js";

function snapshot(jobId: string, evidenceId: string): SourceSnapshot {
  return {
    hash: `snapshot-${jobId}`,
    sourceJobId: jobId,
    source: { kind: "web", contentId: jobId, title: jobId, canProcess: true, media: "text" },
    versionHash: `version-${jobId}`,
    capturedAt: "2026-08-02T00:00:00.000Z",
    transcript: [],
    frames: [],
    evidence: {
      sourceId: jobId,
      items: [{
        id: evidenceId, sourceId: jobId, kind: "web-text", text: `Evidence from ${jobId}`,
        locator: { type: "platform", contentId: jobId, itemId: "text-1" }, provenance: "platform", contentHash: `hash-${jobId}`,
      }],
      degraded: [],
    },
    processingNotes: [],
  };
}

function distillation(jobId: string, snapshotHash: string, evidenceId: string, statement: string): SourceDistillation {
  return {
    cacheKey: `cache-${jobId}`,
    sourceJobId: jobId,
    snapshotHash,
    claims: [{
      id: `claim-${jobId}`,
      topic: "Batching",
      kind: "recommendation",
      statement,
      evidence: [{ sourceJobId: jobId, snapshotHash, evidenceId }],
    }],
    processingNotes: [],
  };
}

describe("OpenAiCollectionSynthesizer", () => {
  it("renders incompatible claims as a conflict, never as an agreement", async () => {
    const left = snapshot("job-a", `ev_${"a".repeat(32)}`);
    const right = snapshot("job-b", `ev_${"b".repeat(32)}`);
    const create = vi.fn()
      .mockResolvedValueOnce({ output_text: JSON.stringify({ clusters: [{ topic: "batching", disposition: "conflict" }] }) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({ issues: [] }) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({
        abstract: "The sources disagree about batching.",
        abstractEvidence: [{ sourceJobId: "job-a", evidenceIds: [`ev_${"a".repeat(32)}`] }],
        agreements: [],
        conflicts: [{
          topic: "Batching",
          positions: [
            { sourceJobId: "job-a", statement: "Use small batches.", evidenceIds: [`ev_${"a".repeat(32)}`] },
            { sourceJobId: "job-b", statement: "Never use small batches.", evidenceIds: [`ev_${"b".repeat(32)}`] },
          ],
        }],
        sections: [],
        cards: [],
      }) });
    const synthesizer = new OpenAiCollectionSynthesizer({ client: { responses: { create } }, model: "summary-model" });

    const result = await synthesizer.synthesize({
      request: { title: "Batching", summaryInstructions: "Compare the sources", obsidian: { project: "Inbox", tags: [] } },
      members: [
        { status: "ready", jobId: "job-a", source: left.source, versionHash: left.versionHash, snapshotHash: left.hash },
        { status: "ready", jobId: "job-b", source: right.source, versionHash: right.versionHash, snapshotHash: right.hash },
      ],
      snapshots: [left, right],
      distillations: [
        distillation("job-a", left.hash, `ev_${"a".repeat(32)}`, "Use small batches."),
        distillation("job-b", right.hash, `ev_${"b".repeat(32)}`, "Never use small batches."),
      ],
      signal: new AbortController().signal,
    });

    expect(result.agreements).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.positions.map((position) => position.sourceJobId)).toEqual(["job-a", "job-b"]);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("rejects a schema-valid final draft that assigns evidence to another source", async () => {
    const left = snapshot("job-a", `ev_${"a".repeat(32)}`);
    const create = vi.fn()
      .mockResolvedValueOnce({ output_text: JSON.stringify({ clusters: [{ topic: "batching", disposition: "agreement" }] }) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({ issues: [] }) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({
        abstract: "A claim.",
        abstractEvidence: [{ sourceJobId: "job-b", evidenceIds: [`ev_${"a".repeat(32)}`] }],
        agreements: [], conflicts: [], sections: [], cards: [],
      }) });
    const synthesizer = new OpenAiCollectionSynthesizer({ client: { responses: { create } }, model: "summary-model" });

    await expect(synthesizer.synthesize({
      request: { title: "Batching", summaryInstructions: "Compare", obsidian: { project: "Inbox", tags: [] } },
      members: [{ status: "ready", jobId: "job-a", source: left.source, versionHash: left.versionHash, snapshotHash: left.hash }],
      snapshots: [left],
      distillations: [distillation("job-a", left.hash, `ev_${"a".repeat(32)}`, "Use small batches.")],
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "AI_EVIDENCE_INVALID" });
  });
});

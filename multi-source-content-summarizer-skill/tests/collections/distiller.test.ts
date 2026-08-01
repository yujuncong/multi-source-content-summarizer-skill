import { describe, expect, it, vi } from "vitest";

import type { SourceSnapshot } from "../../src/domain/contracts.js";
import {
  OpenAiSourceDistiller,
  computeDistillationCacheKey,
} from "../../src/collections/distiller.js";

function snapshot(): SourceSnapshot {
  return {
    hash: "sha256:snapshot",
    sourceJobId: "job-1",
    source: { kind: "web", contentId: "example", title: "Example", canProcess: true, media: "text" },
    versionHash: "version-1",
    capturedAt: "2026-08-02T00:00:00.000Z",
    transcript: [],
    frames: [],
    evidence: {
      sourceId: "web:example@hash:version-1",
      items: [{
        id: `ev_${"a".repeat(32)}`,
        sourceId: "web:example@hash:version-1",
        kind: "web-text",
        text: "The source says to test assumptions.",
        locator: { type: "platform", contentId: "example", itemId: "text-1" },
        provenance: "platform",
        contentHash: "content-hash",
      }],
      degraded: [],
    },
    processingNotes: [],
  };
}

describe("OpenAiSourceDistiller", () => {
  it("creates evidence-grounded source claims with a provider-bound cache key", async () => {
    const create = vi.fn(async () => ({
      output_text: JSON.stringify({
        claims: [{
          topic: "Validation",
          kind: "recommendation",
          statement: "Test assumptions before relying on them.",
          evidenceIds: [`ev_${"a".repeat(32)}`],
        }],
      }),
    }));
    const distiller = new OpenAiSourceDistiller({
      client: { responses: { create } },
      model: "summary-model",
      providerFingerprint: "openai-compatible:https://api.example.test:summary-model",
    });
    const result = await distiller.distill({ snapshot: snapshot(), instructions: "  Focus   on  practices. ", signal: new AbortController().signal });

    expect(result).toMatchObject({
      sourceJobId: "job-1",
      snapshotHash: "sha256:snapshot",
      claims: [{ topic: "Validation", kind: "recommendation", evidence: [{ evidenceId: `ev_${"a".repeat(32)}` }] }],
    });
    expect(result.cacheKey).toBe(computeDistillationCacheKey({
      snapshotHash: "sha256:snapshot",
      instructions: "Focus on practices.",
      providerFingerprint: "openai-compatible:https://api.example.test:summary-model",
    }));
    expect(create).toHaveBeenCalledOnce();
  });

  it("rejects claims that cite evidence outside the immutable snapshot", async () => {
    const distiller = new OpenAiSourceDistiller({
      client: { responses: { create: async () => ({ output_text: JSON.stringify({
        claims: [{ topic: "Bad", kind: "fact", statement: "Unsupported", evidenceIds: [`ev_${"b".repeat(32)}`] }],
      }) }) } },
      model: "summary-model",
      providerFingerprint: "openai:summary-model",
    });

    await expect(distiller.distill({ snapshot: snapshot(), instructions: "Focus", signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: "AI_EVIDENCE_INVALID" });
  });
});

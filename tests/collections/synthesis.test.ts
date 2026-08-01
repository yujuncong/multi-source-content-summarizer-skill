import { describe, expect, it } from "vitest";

import type { DistilledClaim } from "../../src/domain/contracts.js";
import { buildCandidateClusters, type SourcedClaim } from "../../src/collections/synthesis.js";

function claim(statement: string, sourceJobId: string, topic = "Batch processing"): SourcedClaim {
  const value: DistilledClaim = {
    id: `${sourceJobId}-${statement}`,
    topic,
    kind: "recommendation",
    statement,
    evidence: [{ sourceJobId, snapshotHash: `snapshot-${sourceJobId}`, evidenceId: `ev_${sourceJobId.padEnd(32, "a")}` }],
  };
  return { sourceJobId, snapshotHash: `snapshot-${sourceJobId}`, claim: value };
}

describe("buildCandidateClusters", () => {
  it("puts normalized paraphrases in one cluster while retaining both source references", () => {
    const clusters = buildCandidateClusters([
      claim("Use small batches.", "job-a", "Use small batches"),
      claim("Process in smaller batches.", "job-b", "Process in smaller batches"),
    ]);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.claims.map((item) => item.sourceJobId)).toEqual(["job-a", "job-b"]);
    expect(clusters[0]?.claims.flatMap((item) => item.claim.evidence.map((evidence) => evidence.evidenceId)))
      .toEqual([`ev_${"job-a".padEnd(32, "a")}`, `ev_${"job-b".padEnd(32, "a")}`]);
  });

  it("keeps weakly related topics separate", () => {
    const clusters = buildCandidateClusters([
      claim("Use small batches.", "job-a", "Batch processing"),
      claim("Document rollback decisions.", "job-b", "Rollback policy"),
    ]);

    expect(clusters).toHaveLength(2);
  });
});

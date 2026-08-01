import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SkillCandidateWriter } from "../../src/skills/candidate-writer.js";
import type { CollectionSynthesis } from "../../src/domain/contracts.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("SkillCandidateWriter", () => {
  it("creates a review-only skill with hashed references and never touches active skills", async () => {
    const root = mkdtempSync(join(tmpdir(), "mscs-candidate-skill-"));
    directories.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const active = join(vault, "active-skill.md");
    writeFileSync(active, "unchanged");
    const synthesis: CollectionSynthesis = { abstract: "Use evidence.", abstractEvidence: [{ sourceJobId: "job-a", snapshotHash: "snapshot-a", evidenceId: `ev_${"a".repeat(32)}` }], agreements: [], conflicts: [], sections: [], cards: [], processingNotes: [] };
    const writer = new SkillCandidateWriter({ vaultPath: vault, staging: true });

    const output = await writer.write({
      project: "Inbox",
      slug: "research-rules",
      collectionId: "collection-1",
      members: [{ status: "ready", jobId: "job-a", source: { kind: "web", contentId: "a", title: "A", canProcess: true, media: "text" }, versionHash: "version-a", snapshotHash: "snapshot-a" }],
      synthesis,
      signal: new AbortController().signal,
    });

    expect(output.root).toMatch(/[\\/]generated-skills[\\/]research-rules$/);
    expect(readFileSync(output.manifestPath, "utf8")).toContain("fileHashes");
    expect(readFileSync(active, "utf8")).toBe("unchanged");
    expect(readFileSync(output.skillPath, "utf8")).toContain("review-only candidate");
  });

  it.each(["../escape", "CON", "bad space "])("rejects unsafe skill slug %s", async (slug) => {
    const root = mkdtempSync(join(tmpdir(), "mscs-candidate-skill-"));
    directories.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const writer = new SkillCandidateWriter({ vaultPath: vault });
    await expect(writer.write({ project: "Inbox", slug, collectionId: "c", members: [], synthesis: { abstract: "x", abstractEvidence: [], agreements: [], conflicts: [], sections: [], cards: [], processingNotes: [] }, signal: new AbortController().signal })).rejects.toMatchObject({ code: "SKILL_CANDIDATE_INVALID" });
  });
});

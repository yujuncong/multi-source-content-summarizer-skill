import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { SourceDescriptor, SummaryResult } from "../../src/domain/contracts.js";
import { createObsidianOutputAdapter } from "../../src/outputs/obsidian.js";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-obsidian-"));
  const vault = path.join(root, "vault"); const evidence = path.join(root, "evidence");
  mkdirSync(vault); mkdirSync(evidence);
  const frame = path.join(evidence, "frame.jpg"); writeFileSync(frame, "trusted-frame");
  const source: SourceDescriptor = { kind: "bilibili", contentId: "BV/../bad:\nid", title: "Title\n---\nmalicious: true [[Ghost]]", canonicalUrl: "https://www.bilibili.com/video/BV1safe", canProcess: true, media: "video" };
  const summary: SummaryResult = {
    abstract: "Abstract ![[Ghost.png]] and [external](https://example.com)",
    abstractEvidence: [{ timestampMs: 1_000, framePath: frame, sourceQuote: "quoted" }],
    sections: [{ title: "Section [[Ghost]]", body: "Body\n```md\n[[CodeOnly]]\n```", evidence: [{ timestampMs: 1_000, framePath: frame }] }],
    cards: [
      { slug: "alpha", title: "Alpha", summary: "Alpha summary", body: "Alpha body", links: ["beta", "missing", "../escape"], provenance: "extracted", evidence: [{ timestampMs: 1_000, framePath: frame }] },
      { slug: "beta", title: "Beta", summary: "Beta summary", body: "Beta body", links: [], provenance: "inferred", evidence: [{ timestampMs: 1_000, sourceQuote: "quoted" }] },
      { slug: "unused", title: "Unused", summary: "Unused summary", body: "Unused body", links: [], provenance: "ambiguous", evidence: [{ timestampMs: 1_000, sourceQuote: "quoted" }] },
    ],
  };
  return { root, vault, frame, source, summary };
}

describe("Obsidian output", () => {
  it("renders trusted document and media evidence without exposing local paths", async () => {
    const value = fixture();
    value.summary.abstractEvidence = [
      {
        evidenceId: `ev_${"a".repeat(32)}`,
        pageNumber: 4,
        blockId: "pdf-p4-b2",
        sourceQuote: "document fact",
      },
      {
        evidenceId: `ev_${"b".repeat(32)}`,
        timestampMs: 61_000,
        endTimestampMs: 64_000,
        speaker: "SPEAKER_01",
        sourceQuote: "spoken fact",
      },
    ];

    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal },
      { versionHash: "evidence-locations-v1" },
    );
    const note = readFileSync(receipt.sourceNote, "utf8");

    expect(note).toContain("第 4 页 · pdf\\-p4\\-b2");
    expect(note).toContain("00:01:01–00:01:04 · SPEAKER\\_01");
    expect(note).toContain(`ev\\_${"a".repeat(32)}`);
    expect(note).not.toContain(path.dirname(value.frame));
  });

  it("renders host-owned degradation notes separately from factual evidence", async () => {
    const value = fixture();
    value.summary.processingNotes = [
      {
        code: "DOCUMENT_STRUCTURE_DEGRADED",
        message: "Page 2 contained no readable text",
        severity: "warning",
      },
    ];

    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal },
      { versionHash: "processing-notes-v1" },
    );
    const note = readFileSync(receipt.sourceNote, "utf8");

    expect(note).toContain("## 处理说明");
    expect(note).toContain("DOCUMENT\\_STRUCTURE\\_DEGRADED");
    expect(note).toContain("Page 2 contained no readable text");
  });

  it("publishes quoted web evidence without inventing a media timestamp", async () => {
    const value = fixture();
    const source: SourceDescriptor = { kind: "web", contentId: "article", title: "Article", canonicalUrl: "https://example.com/article", canProcess: true, media: "text" };
    const quote = "Exact quoted article text";
    const summary: SummaryResult = { abstract: "Summary", abstractEvidence: [{ sourceQuote: quote }], sections: [], cards: [] };

    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source, summary, signal: new AbortController().signal }, { versionHash: "text-v1" },
    );

    const note = readFileSync(receipt.sourceNote, "utf8");
    expect(note).toContain(quote);
    expect(note).toContain("来源: <https://example.com/article>");
    expect(note).not.toMatch(/00:00:00/);
  });

  it("publishes a complete source note, retained screenshots, and only supported bidirectional card links", async () => {
    const value = fixture();
    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal },
      { versionHash: "sha256:version-1", transcriptReference: "transcripts/job-1.json" },
    );

    expect(receipt.verified).toBe(true);
    expect(receipt.sourceNote).toMatch(/Sources[\\/].+\.md$/);
    expect(receipt.cards).toHaveLength(3);
    expect(receipt.retainedAttachments).toHaveLength(1);
    const note = readFileSync(receipt.sourceNote, "utf8");
    expect(note).toContain('platform: "bilibili"');
    expect(note).toContain('content_id: "BV/../bad:\\nid"');
    expect(note).toContain('version_hash: "sha256:version-1"');
    expect(note).toContain("## 完整总结"); expect(note).toContain("## 章节"); expect(note).toContain("## 关键截图"); expect(note).toContain("## 行动项"); expect(note).toContain("## 主题知识卡片"); expect(note).toContain("## 转录引用");
    expect(note).toContain("00:00:01"); expect(note).toContain(value.source.canonicalUrl!);
    expect(note).toContain("![[attachments/");
    expect(note).not.toContain("![[Ghost.png]]"); expect(note).not.toContain("[[Ghost]]");
    expect(note).not.toContain("\n---\nmalicious: true");
    const alpha = readFileSync(receipt.cards.find((file) => file.endsWith("--alpha.md"))!, "utf8");
    const beta = readFileSync(receipt.cards.find((file) => file.endsWith("--beta.md"))!, "utf8");
    const unused = readFileSync(receipt.cards.find((file) => file.endsWith("--unused.md"))!, "utf8");
    expect(alpha).toContain("--beta]]"); expect(beta).toContain("--alpha]]");
    expect(alpha).not.toContain("missing"); expect(alpha).not.toContain("escape"); expect(unused).not.toContain("--alpha]]");
    expect(note).not.toContain("malicious: true\n");
    expect(readFileSync(receipt.retainedAttachments[0]!, "utf8")).toBe("trusted-frame");
  });

  it("is idempotent for one version and overwrites the same source note for a changed version", async () => {
    const value = fixture(); const adapter = createObsidianOutputAdapter({ vaultPath: value.vault }); const signal = new AbortController().signal;
    const first = await adapter.publish({ source: value.source, summary: value.summary, signal }, { versionHash: "v1" });
    const before = readdirSync(path.dirname(first.sourceNote)).sort();
    const duplicate = await adapter.publish({ source: value.source, summary: value.summary, signal }, { versionHash: "v1" });
    expect(duplicate).toEqual(first); expect(readdirSync(path.dirname(first.sourceNote)).sort()).toEqual(before);
    const changedSummary = { ...value.summary, abstract: "Updated abstract" };
    const changed = await adapter.publish({ source: { ...value.source, title: "Renamed" }, summary: changedSummary, signal }, { versionHash: "v2" });
    expect(changed.sourceNote).toBe(first.sourceNote);
    expect(readFileSync(changed.sourceNote, "utf8")).toContain('version_hash: "v2"');
    expect(readFileSync(changed.sourceNote, "utf8")).toContain("Updated abstract");
    expect(readdirSync(path.dirname(first.sourceNote)).filter((name) => name.endsWith(".md"))).toHaveLength(1);
  });

  it("hashes an existing binary screenshot as raw bytes on idempotent republish", async () => {
    const value = fixture(); const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80, 0xfe, 0x7f]); writeFileSync(value.frame, bytes);
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault }); const input = { source: value.source, summary: value.summary, signal: new AbortController().signal };
    const first = await adapter.publish(input, { versionHash: "binary-v1" });
    const second = await adapter.publish(input, { versionHash: "binary-v1" });
    expect(second).toEqual(first); expect(readFileSync(second.retainedAttachments[0]!)).toEqual(bytes);
  });

  it("does not rebuild the trusted attachment baseline from an earlier mutable target", async () => {
    const value = fixture(); const firstBytes = Buffer.from([0xff, 0xd8, 0x00, 0x80]); const secondBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xfe]);
    writeFileSync(value.frame, firstBytes); const second = path.join(path.dirname(value.frame), "second.png"); writeFileSync(second, secondBytes);
    value.summary.sections.push({ title: "Second frame", body: "Second body", evidence: [{ timestampMs: 2_000, framePath: second }] });
    const firstHash = createHash("sha256").update(firstBytes).digest("hex"); let validations = 0;
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "afterAttachmentValidation" && ++validations === 2) writeFileSync(path.join(value.vault, "attachments", `evidence-${firstHash.slice(0, 12)}.jpg`), "tampered-after-first-copy");
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "two-frames" })).rejects.toMatchObject({ code: "OBSIDIAN_CONTENT_CHANGED" });
  });

  it("keeps every staging artifact strictly under _staging", async () => {
    const value = fixture();
    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault, staging: true }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" },
    );
    const staging = path.join(value.vault, "_staging");
    for (const file of [receipt.sourceNote, ...receipt.cards, ...receipt.retainedAttachments]) expect(path.relative(staging, file)).not.toMatch(/^\.\.(?:[\\/]|$)/);
    expect(readdirSync(value.vault)).toEqual(["_staging"]);
  });

  it("rejects a symlinked vault and a destination junction without modifying their targets", async () => {
    const value = fixture(); const linkedVault = path.join(value.root, "linked-vault"); symlinkSync(value.vault, linkedVault, "junction");
    expect(() => createObsidianOutputAdapter({ vaultPath: linkedVault })).toThrow(/real directory|symlink|junction/i);
    const outside = path.join(value.root, "outside"); mkdirSync(outside); writeFileSync(path.join(outside, "owned.txt"), "valuable");
    symlinkSync(outside, path.join(value.vault, "attachments"), "junction");
    await expect(createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" },
    )).rejects.toMatchObject({ code: "OBSIDIAN_PATH_UNSAFE" });
    expect(readFileSync(path.join(outside, "owned.txt"), "utf8")).toBe("valuable");
  });

  it("fails closed on attachment identity races and does not return a verified receipt", async () => {
    const value = fixture(); const replacement = path.join(value.root, "replacement.jpg"); writeFileSync(replacement, "replacement");
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "afterAttachmentValidation") { unlinkSync(value.frame); symlinkSync(replacement, value.frame, "file"); }
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" })).rejects.toMatchObject({ code: "OBSIDIAN_PATH_RACE" });
    expect(readFileSync(replacement, "utf8")).toBe("replacement");
  });

  it("rechecks the vault identity after validation before creating any output", async () => {
    const value = fixture(); const moved = path.join(value.root, "moved-vault"); const outside = path.join(value.root, "outside-vault"); mkdirSync(outside);
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "afterVaultValidation") { renameSync(value.vault, moved); symlinkSync(outside, value.vault, "junction"); }
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" })).rejects.toMatchObject({ code: "OBSIDIAN_PATH_RACE" });
    expect(readdirSync(outside)).toEqual([]);
  });

  it("never reports verified when a generated link target disappears before verification", async () => {
    const value = fixture(); let removed = false;
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "beforeVerification" && !removed) { removed = true; unlinkSync(path.join(value.vault, "Cards", readdirSync(path.join(value.vault, "Cards"))[0]!)); }
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" })).rejects.toBeDefined();
  });

  it("rejects a byte-identical vault replacement before verification", async () => {
    const value = fixture(); const moved = path.join(value.root, "original-vault"); const replacement = path.join(value.root, "replacement-vault"); cpSync(value.vault, replacement, { recursive: true });
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "beforeVerification") { renameSync(value.vault, moved); renameSync(replacement, value.vault); }
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" })).rejects.toMatchObject({ code: "OBSIDIAN_PATH_RACE" });
  });

  it("binds verification to generated note bytes and rejects tampering", async () => {
    const value = fixture();
    const adapter = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase, target) => {
      if (phase === "beforeVerification") writeFileSync(target, `${readFileSync(target, "utf8")}\ntampered\n`);
    } });
    await expect(adapter.publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" })).rejects.toMatchObject({ code: "OBSIDIAN_CONTENT_CHANGED" });
  });

  it("rechecks content hashes on the idempotent fast path", async () => {
    const value = fixture(); const input = { source: value.source, summary: value.summary, signal: new AbortController().signal };
    await createObsidianOutputAdapter({ vaultPath: value.vault }).publish(input, { versionHash: "v1" });
    let changed = false;
    const duplicate = createObsidianOutputAdapter({ vaultPath: value.vault, raceHook: async (phase) => {
      if (phase === "beforeVerification" && !changed) { changed = true; const card = path.join(value.vault, "Cards", readdirSync(path.join(value.vault, "Cards"))[0]!); writeFileSync(card, `${readFileSync(card, "utf8")}\ntampered\n`); }
    } });
    await expect(duplicate.publish(input, { versionHash: "v1" })).rejects.toMatchObject({ code: "OBSIDIAN_CONTENT_CHANGED" });
  });

  it("verifies copied attachment hashes and rejects unsafe version/frontmatter values", async () => {
    const value = fixture(); const digest = createHash("sha256").update("trusted-frame").digest("hex");
    const receipt = await createObsidianOutputAdapter({ vaultPath: value.vault }).publish({ source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v\n---\nowned: true" });
    expect(path.basename(receipt.retainedAttachments[0]!)).toContain(digest.slice(0, 12));
    const note = readFileSync(receipt.sourceNote, "utf8");
    expect(note).toContain('version_hash: "v\\n---\\nowned: true"'); expect(note).not.toContain("\nowned: true\n");
  });

  it("rejects a source URL that can break out of an autolink", async () => {
    const value = fixture(); value.source.canonicalUrl = "https://example.com/>\n[[Ghost]]";
    await expect(createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" },
    )).rejects.toMatchObject({ code: "OBSIDIAN_CONTENT_INVALID" });
    expect(readdirSync(value.vault)).toEqual([]);
  });

  it.each([undefined, Number.NaN, -1])("rejects an invalid evidence timestamp %s before creating output", async (timestampMs) => {
    const value = fixture(); value.summary.cards[0]!.evidence[0] = { timestampMs, framePath: value.frame };
    await expect(createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal }, { versionHash: "v1" },
    )).rejects.toMatchObject({ code: "OBSIDIAN_EVIDENCE_INVALID" });
    expect(readdirSync(value.vault)).toEqual([]);
  });

  it.each([
    { evidenceId: "ev_not-valid", sourceQuote: "quote" },
    { evidenceId: `ev_${"a".repeat(32)}`, pageNumber: 0, blockId: "p0" },
    { evidenceId: `ev_${"a".repeat(32)}`, timestampMs: 2_000, endTimestampMs: 1_000 },
    { evidenceId: `ev_${"a".repeat(32)}`, timestampMs: 1_000, speaker: "Alice" },
  ])("rejects invalid resolved evidence fields before creating output", async (invalid) => {
    const value = fixture();
    value.summary.abstractEvidence = [invalid];
    await expect(createObsidianOutputAdapter({ vaultPath: value.vault }).publish(
      { source: value.source, summary: value.summary, signal: new AbortController().signal },
      { versionHash: "invalid-resolved-evidence" },
    )).rejects.toMatchObject({ code: "OBSIDIAN_EVIDENCE_INVALID" });
    expect(readdirSync(value.vault)).toEqual([]);
  });
});

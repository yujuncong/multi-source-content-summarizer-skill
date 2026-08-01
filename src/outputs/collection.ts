import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import type { CollectionEvidenceReference, CollectionOutputAdapter, CollectionPublishReceipt, SourceSnapshot } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { renderCollectionCard, renderCollectionNote, type CollectionTemplateInput } from "./collection-templates.js";

export interface CollectionOutputOptions { vaultPath: string; staging?: boolean }

function samePath(left: string, right: string): boolean { return process.platform === "win32" ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase() : path.normalize(left) === path.normalize(right); }
function nested(target: string, root: string): boolean { const relative = path.relative(root, target); return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safePart(value: string): string { const result = value.normalize("NFKC").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64); return result || "collection"; }
function safeMarkdown(value: string): string { return value.normalize("NFKC").replace(/[\r\n]+/g, " ").replace(/([\\`*_{}\[\]<>|])/g, "\\$1").trim(); }
function abort(signal: AbortSignal): void { if (signal.aborted) throw new AppError({ code: "OBSIDIAN_ABORTED", retryable: false, publicMessage: "Obsidian publishing was cancelled" }); }

export function createCollectionOutputAdapter(options: CollectionOutputOptions): CollectionOutputAdapter {
  return new CollectionOutputAdapterImpl(options);
}

class CollectionOutputAdapterImpl implements CollectionOutputAdapter {
  private readonly vault: string;
  private readonly vaultReal: string;

  constructor(private readonly options: CollectionOutputOptions) {
    this.vault = path.resolve(options.vaultPath);
    try {
      const stats = lstatSync(this.vault);
      this.vaultReal = realpathSync(this.vault);
      if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(this.vault, this.vaultReal)) throw new Error("unsafe vault");
    } catch (cause) {
      throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian vault must be a real directory", cause });
    }
  }

  async publish(input: Parameters<CollectionOutputAdapter["publish"]>[0]): Promise<CollectionPublishReceipt> {
    abort(input.signal);
    const evidence = this.validateEvidence(input);
    const project = await this.ensureDirectory(this.options.staging ? await this.ensureDirectory(this.vault, "_staging") : this.vault, safePart(input.request.obsidian.project));
    const collections = await this.ensureDirectory(project, "Collections");
    const cards = await this.ensureDirectory(project, "Collection Cards");
    const stem = `collection-${safePart(input.collectionId)}-${digest(input.collectionId).slice(0, 10)}`;
    const collectionNote = path.join(collections, `${stem}.md`);
    const cardTargets = new Map(input.synthesis.cards.map((card) => [card.slug, `Collection Cards/${stem}--${safePart(card.slug)}`]));
    const template: CollectionTemplateInput = {
      title: input.request.title,
      versionHash: digest(JSON.stringify({ collectionId: input.collectionId, synthesis: input.synthesis, members: input.members })),
      tags: input.request.obsidian.tags,
      members: input.members,
      synthesis: input.synthesis,
      cardTargets,
      citation: (references) => references.map((reference) => this.citation(reference, evidence)),
      safe: safeMarkdown,
      collectionTarget: `Collections/${stem}`,
    };
    const note = renderCollectionNote(template);
    const cardFiles = input.synthesis.cards.map((card) => path.join(cards, `${stem}--${safePart(card.slug)}.md`));
    const cardTexts = input.synthesis.cards.map((card) => renderCollectionCard(template, card, card.links.filter((slug) => cardTargets.has(slug))));
    for (let index = 0; index < cardFiles.length; index += 1) await this.atomicWrite(cardFiles[index]!, cardTexts[index]!, cards, input.signal);
    await this.atomicWrite(collectionNote, note, collections, input.signal);
    await this.verifyText(collectionNote, note, collections);
    for (let index = 0; index < cardFiles.length; index += 1) await this.verifyText(cardFiles[index]!, cardTexts[index]!, cards);
    return { collectionNote, cards: cardFiles, retainedAttachments: [], verified: true };
  }

  private validateEvidence(input: Parameters<CollectionOutputAdapter["publish"]>[0]): Map<string, SourceSnapshot> {
    const members = new Map(input.members.filter((member): member is Extract<typeof member, { status: "ready" }> => member.status === "ready").map((member) => [member.jobId, member]));
    const snapshots = new Map(input.snapshots.map((snapshot) => [snapshot.sourceJobId, snapshot]));
    const validate = (reference: CollectionEvidenceReference): void => {
      const member = members.get(reference.sourceJobId);
      const snapshot = snapshots.get(reference.sourceJobId);
      if (!member || !snapshot || member.snapshotHash !== reference.snapshotHash || snapshot.hash !== reference.snapshotHash || !snapshot.evidence.items.some((item) => item.id === reference.evidenceId)) {
        throw new AppError({ code: "COLLECTION_EVIDENCE_INVALID", retryable: false, publicMessage: "Collection citation does not belong to a selected source snapshot" });
      }
    };
    for (const reference of input.synthesis.abstractEvidence) validate(reference);
    for (const agreement of input.synthesis.agreements) for (const reference of agreement.evidence) validate(reference);
    for (const conflict of input.synthesis.conflicts) for (const position of conflict.positions) for (const reference of position.evidence) validate(reference);
    for (const section of input.synthesis.sections) for (const reference of section.evidence) validate(reference);
    for (const card of input.synthesis.cards) for (const reference of card.evidence) validate(reference);
    return snapshots;
  }

  private citation(reference: CollectionEvidenceReference, snapshots: ReadonlyMap<string, SourceSnapshot>): string {
    const snapshot = snapshots.get(reference.sourceJobId)!;
    const item = snapshot.evidence.items.find((candidate) => candidate.id === reference.evidenceId)!;
    const location = item.locator.type === "media"
      ? `时间 ${Math.floor(item.locator.startMs / 1000)}s${item.locator.speaker ? ` · ${item.locator.speaker}` : ""}`
      : item.locator.type === "document"
        ? `页 ${item.locator.pageNumber ?? "?"} · 块 ${item.locator.blockId}`
        : item.locator.type === "web"
          ? `网页引文 ${item.locator.quoteHash.slice(0, 12)}`
          : `条目 ${item.locator.itemId ?? item.locator.contentId}`;
    return `- ${safeMarkdown(snapshot.source.title)}（${safeMarkdown(reference.sourceJobId)} · ${safeMarkdown(snapshot.versionHash)}）· ${safeMarkdown(reference.evidenceId)} · ${safeMarkdown(location)}`;
  }

  private async ensureDirectory(parent: string, name: string): Promise<string> {
    const target = path.resolve(parent, name);
    if (!nested(target, this.vaultReal)) throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian output path is unsafe" });
    await mkdir(target, { recursive: false }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const stats = await lstat(target); const resolved = await realpath(target);
    if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(target, resolved) || !nested(resolved, this.vaultReal)) throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian output directory is unsafe" });
    return target;
  }

  private async atomicWrite(target: string, contents: string, directory: string, signal: AbortSignal): Promise<void> {
    abort(signal);
    const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      abort(signal);
      await rename(temporary, target);
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }

  private async verifyText(target: string, expected: string, directory: string): Promise<void> {
    const stats = await lstat(target); const resolved = await realpath(target);
    if (!stats.isFile() || stats.isSymbolicLink() || !samePath(target, resolved) || path.dirname(target) !== directory) throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian output verification failed" });
    if (digest(await readFile(target, "utf8")) !== digest(expected)) throw new AppError({ code: "OBSIDIAN_CONTENT_CHANGED", retryable: false, publicMessage: "Obsidian output changed during publishing" });
  }
}

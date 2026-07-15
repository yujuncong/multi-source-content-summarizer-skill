import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import type { EvidenceReference, OutputAdapter, PublishContext, PublishReceipt } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { safeCardSlug, supportedBidirectionalLinks } from "./links.js";
import { renderCardNote, renderSourceNote } from "./templates.js";

interface Identity { dev: number; ino: number }
export type ObsidianRacePhase = "afterVaultValidation" | "afterAttachmentValidation" | "beforeNoteRename" | "beforeVerification";
export interface ObsidianOutputOptions { vaultPath: string; staging?: boolean; raceHook?: (phase: ObsidianRacePhase, target: string) => void | Promise<void> }

function identity(stats: { dev: number; ino: number }): Identity { return { dev: stats.dev, ino: stats.ino }; }
function sameIdentity(a: Identity, b: Identity): boolean { return a.dev === b.dev && a.ino === b.ino; }
function nestedOrEqual(child: string, root: string): boolean { const relative = path.relative(root, child); return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); }
function digestText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safeIdentityPart(value: string): string { const clean = value.normalize("NFKC").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48); return clean || "content"; }
function allEvidence(input: Parameters<OutputAdapter["publish"]>[0]): EvidenceReference[] { return [...input.summary.abstractEvidence, ...input.summary.sections.flatMap((section) => section.evidence), ...input.summary.cards.flatMap((card) => card.evidence)]; }
function abort(signal: AbortSignal): void { if (signal.aborted) throw new AppError({ code: "OBSIDIAN_ABORTED", retryable: false, publicMessage: "Obsidian publishing was cancelled" }); }
async function hashFile(file: string): Promise<string> { return createHash("sha256").update(await readFile(file)).digest("hex"); }
function canonicalSourceUrl(value: string | undefined): string {
  if (!value || value.length > 4_096 || /[\u0000-\u0020\u007f<>"{}]/.test(value)) throw new AppError({ code: "OBSIDIAN_CONTENT_INVALID", retryable: false, publicMessage: "A safe canonical HTTP source URL is required for citations" });
  try { const parsed = new URL(value); if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error("unsafe URL"); return parsed.toString(); }
  catch (cause) { throw new AppError({ code: "OBSIDIAN_CONTENT_INVALID", retryable: false, publicMessage: "A safe canonical HTTP source URL is required for citations", cause }); }
}

export function createObsidianOutputAdapter(options: ObsidianOutputOptions): OutputAdapter {
  return new ObsidianOutputAdapter(options);
}

class ObsidianOutputAdapter implements OutputAdapter {
  private readonly vault: string; private readonly vaultReal: string; private readonly vaultIdentity: Identity;
  constructor(private readonly options: ObsidianOutputOptions) {
    this.vault = path.resolve(options.vaultPath);
    try {
      const stats = lstatSync(this.vault); this.vaultReal = realpathSync(this.vault);
      if (!stats.isDirectory() || stats.isSymbolicLink() || this.vaultReal !== this.vault) throw new Error("not a real directory");
      this.vaultIdentity = identity(stats);
    } catch (cause) { throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian vault must be a real directory, not a symlink or junction", cause }); }
  }

  async publish(input: Parameters<OutputAdapter["publish"]>[0], context: PublishContext): Promise<PublishReceipt> {
    abort(input.signal);
    const safeSource = { ...input.source, canonicalUrl: canonicalSourceUrl(input.source.canonicalUrl) };
    if (!context.versionHash || context.versionHash.length > 512 || input.source.contentId.length > 1_024 || input.source.title.length > 4_096) throw new AppError({ code: "OBSIDIAN_CONTENT_INVALID", retryable: false, publicMessage: "Obsidian source metadata is invalid" });
    await this.assertIdentity(this.vault, this.vaultReal, this.vaultIdentity); await this.options.raceHook?.("afterVaultValidation", this.vault); await this.assertIdentity(this.vault, this.vaultReal, this.vaultIdentity);
    const root = this.options.staging ? await this.ensureDirectory(this.vault, "_staging") : this.vault;
    const sources = await this.ensureDirectory(root, "Sources"); const cardsDir = await this.ensureDirectory(root, "Cards"); const attachments = await this.ensureDirectory(root, "attachments");
    const sourceStem = `${input.source.kind}-${safeIdentityPart(input.source.contentId)}-${digestText(`${input.source.kind}:${input.source.contentId}`).slice(0, 10)}`;
    const sourceNote = path.join(sources, `${sourceStem}.md`);
    const cardTargetBySlug = new Map(input.summary.cards.map((card) => [safeCardSlug(card.slug), `Cards/${sourceStem}--${card.slug}`]));
    const cardFiles = input.summary.cards.map((card) => path.join(cardsDir, `${sourceStem}--${card.slug}.md`));
    const framePaths = [...new Set(allEvidence(input).flatMap((evidence) => evidence.framePath ? [evidence.framePath] : []))];
    const attachmentBySource = new Map<string, string>(); const retainedAttachments: string[] = [];
    for (const frame of framePaths) {
      abort(input.signal); const copied = await this.copyVerifiedAttachment(frame, attachments); attachmentBySource.set(frame, `attachments/${path.basename(copied)}`); if (!retainedAttachments.includes(copied)) retainedAttachments.push(copied);
    }
    const links = supportedBidirectionalLinks(input.summary.cards);
    const renderContext = { source: safeSource, summary: input.summary, versionHash: context.versionHash, sourceStem, attachmentBySource, cardTargetBySlug, ...(context.transcriptReference ? { transcriptReference: context.transcriptReference } : {}) };
    const sourceText = renderSourceNote(renderContext);
    const cardTexts = input.summary.cards.map((card) => renderCardNote(card, renderContext, links.get(card.slug)!));
    const receipt = { sourceNote, cards: cardFiles, retainedAttachments, verified: true } satisfies PublishReceipt;
    const existing = await this.readIfRegular(sourceNote);
    if (existing && this.frontmatterVersion(existing) === context.versionHash) { await this.verifyReceipt(receipt, root); return receipt; }
    for (let index = 0; index < cardFiles.length; index += 1) await this.atomicWrite(cardFiles[index]!, cardTexts[index]!, cardsDir, input.signal);
    await this.atomicWrite(sourceNote, sourceText, sources, input.signal);
    await this.options.raceHook?.("beforeVerification", sourceNote); await this.verifyReceipt(receipt, root); return receipt;
  }

  private async ensureDirectory(root: string, relative: string): Promise<string> {
    const target = path.resolve(root, relative); if (!nestedOrEqual(target, this.vaultReal)) this.unsafe("Directory escapes the Obsidian vault");
    await this.assertSafeDirectory(root);
    try { await mkdir(target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stats = await lstat(target); const resolved = await realpath(target);
    if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== target || !nestedOrEqual(resolved, this.vaultReal)) this.unsafe("Obsidian output directory is unsafe");
    return target;
  }

  private async copyVerifiedAttachment(sourcePath: string, directory: string): Promise<string> {
    const source = path.resolve(sourcePath); let stats;
    try { stats = await lstat(source); } catch (cause) { throw new AppError({ code: "OBSIDIAN_ATTACHMENT_INVALID", retryable: false, publicMessage: "Evidence screenshot is unavailable", cause }); }
    const resolved = await realpath(source); if (!stats.isFile() || stats.isSymbolicLink() || resolved !== source) this.unsafe("Evidence screenshot must be a real regular file");
    const sourceIdentity = identity(stats); const hash = await hashFile(source); await this.options.raceHook?.("afterAttachmentValidation", source);
    await this.assertIdentity(source, resolved, sourceIdentity); await this.assertSafeDirectory(directory);
    const extension = /^\.[A-Za-z0-9]{1,8}$/.test(path.extname(source)) ? path.extname(source).toLowerCase() : ".bin";
    const target = path.join(directory, `evidence-${hash.slice(0, 12)}${extension}`); const existing = await this.readIfRegular(target);
    if (existing !== undefined) { if (digestText(existing) !== hash) this.unsafe("Existing attachment hash does not match its name"); return target; }
    const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      await copyFile(source, temporary, constants.COPYFILE_EXCL); await this.assertIdentity(source, resolved, sourceIdentity);
      const tempStats = await lstat(temporary); if (!tempStats.isFile() || tempStats.isSymbolicLink() || await hashFile(temporary) !== hash) this.unsafe("Copied attachment failed identity verification");
      await this.assertSafeDirectory(directory); await rename(temporary, target);
      if (await hashFile(target) !== hash) this.unsafe("Published attachment failed hash verification"); return target;
    } finally { await unlink(temporary).catch(() => undefined); }
  }

  private async atomicWrite(target: string, contents: string, directory: string, signal: AbortSignal): Promise<void> {
    abort(signal); await this.assertSafeDirectory(directory); const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
    let handle;
    try { handle = await open(temporary, "wx", 0o600); await handle.writeFile(contents, "utf8"); await handle.sync(); await handle.close(); handle = undefined; await this.options.raceHook?.("beforeNoteRename", target); abort(signal); await this.assertSafeDirectory(directory); await rename(temporary, target); }
    finally { await handle?.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
  }

  private async verifyReceipt(receipt: PublishReceipt, root: string): Promise<void> {
    for (const file of [receipt.sourceNote, ...receipt.cards, ...receipt.retainedAttachments]) await this.assertRegularTarget(file, root);
    for (const note of [receipt.sourceNote, ...receipt.cards]) {
      const contents = await readFile(note, "utf8");
      for (const target of this.extractVaultTargets(contents)) {
        if (target.includes("..") || path.isAbsolute(target)) this.unsafe("Obsidian note contains an unsafe local target");
        const suffix = path.extname(target) ? "" : ".md"; await this.assertRegularTarget(path.join(root, `${target}${suffix}`), root);
      }
    }
  }

  private extractVaultTargets(markdown: string): string[] {
    const withoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n/, "");
    const withoutCode = withoutFrontmatter.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, ""); const targets: string[] = [];
    const regex = /(!?)\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g; let match: RegExpExecArray | null;
    while ((match = regex.exec(withoutCode))) { if (match.index > 0 && withoutCode[match.index - 1] === "\\") continue; targets.push(match[2]!.trim().replaceAll("/", path.sep)); }
    return targets;
  }

  private frontmatterVersion(contents: string): string | undefined { const match = /^---\n[\s\S]*?^version_hash: ("(?:[^"\\]|\\.)*")$/m.exec(contents); if (!match) return undefined; try { return JSON.parse(match[1]!); } catch { return undefined; } }
  private async readIfRegular(file: string): Promise<string | undefined> { try { const stats = await lstat(file); if (!stats.isFile() || stats.isSymbolicLink() || await realpath(file) !== file) this.unsafe("Existing Obsidian artifact is unsafe"); return await readFile(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } }
  private async assertSafeDirectory(directory: string): Promise<void> { const stats = await lstat(directory); const resolved = await realpath(directory); if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== directory || !nestedOrEqual(resolved, this.vaultReal)) this.unsafe("Obsidian output directory identity is unsafe"); await this.assertIdentity(this.vault, this.vaultReal, this.vaultIdentity); }
  private async assertRegularTarget(file: string, root: string): Promise<void> { const target = path.resolve(file); if (!nestedOrEqual(target, root)) this.unsafe("Obsidian target escapes the publication root"); const stats = await lstat(target); const resolved = await realpath(target); if (!stats.isFile() || stats.isSymbolicLink() || resolved !== target || !nestedOrEqual(resolved, root)) this.unsafe("Obsidian target verification failed"); }
  private async assertIdentity(file: string, expectedReal: string, expected: Identity): Promise<void> { try { const stats = await lstat(file); const resolved = await realpath(file); if (stats.isSymbolicLink() || resolved !== expectedReal || !sameIdentity(identity(stats), expected)) throw new Error("identity changed"); } catch (cause) { throw new AppError({ code: "OBSIDIAN_PATH_RACE", retryable: false, publicMessage: "Obsidian path identity changed during publishing", cause }); } }
  private unsafe(message: string): never { throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: message }); }
}

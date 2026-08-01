import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import type { CollectionMember, CollectionSynthesis } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";

export interface SkillCandidateWriterOptions { vaultPath: string; staging?: boolean }
export interface SkillCandidateInput {
  project: string;
  slug: string;
  collectionId: string;
  members: CollectionMember[];
  synthesis: CollectionSynthesis;
  signal: AbortSignal;
}
export interface SkillCandidateReceipt { root: string; skillPath: string; manifestPath: string; files: string[]; verified: boolean }

const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function samePath(left: string, right: string): boolean { return process.platform === "win32" ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase() : path.normalize(left) === path.normalize(right); }
function nested(target: string, root: string): boolean { const relative = path.relative(root, target); return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)); }
function hash(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function safeProject(value: string): string { const result = value.normalize("NFKC").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64); if (!result) throw invalid("Skill candidate project is invalid"); return result; }
function invalid(message: string): AppError { return new AppError({ code: "SKILL_CANDIDATE_INVALID", retryable: false, publicMessage: message }); }
function abort(signal: AbortSignal): void { if (signal.aborted) throw new AppError({ code: "SKILL_CANDIDATE_ABORTED", retryable: false, publicMessage: "Skill candidate writing was cancelled" }); }
function safeText(value: string): string { return value.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\u0000/g, "").slice(0, 100_000); }

export class SkillCandidateWriter {
  private readonly vault: string;
  private readonly vaultReal: string;

  constructor(private readonly options: SkillCandidateWriterOptions) {
    this.vault = path.resolve(options.vaultPath);
    try {
      const stats = lstatSync(this.vault); this.vaultReal = realpathSync(this.vault);
      if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(this.vault, this.vaultReal)) throw new Error("unsafe vault");
    } catch (cause) {
      throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Obsidian vault must be a real directory", cause });
    }
  }

  async write(input: SkillCandidateInput): Promise<SkillCandidateReceipt> {
    abort(input.signal);
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.slug) || reserved.test(input.slug)) throw invalid("Skill candidate slug is invalid");
    const base = this.options.staging ? await this.ensureDirectory(this.vault, "_staging") : this.vault;
    const project = await this.ensureDirectory(base, safeProject(input.project));
    const generated = await this.ensureDirectory(project, "generated-skills");
    const root = await this.ensureDirectory(generated, input.slug);
    const references = await this.ensureDirectory(root, "references");
    const skillPath = path.join(root, "SKILL.md");
    const referencePath = path.join(references, "collection-synthesis.md");
    const reference = this.renderReference(input);
    const skill = this.renderSkill(input);
    await this.atomicWrite(referencePath, reference, references, input.signal);
    await this.atomicWrite(skillPath, skill, root, input.signal);
    const manifestPath = path.join(root, "manifest.json");
    const fileHashes = { "SKILL.md": hash(skill), "references/collection-synthesis.md": hash(reference) };
    const manifest = `${JSON.stringify({
      type: "review-only-skill-candidate",
      collectionId: input.collectionId,
      slug: input.slug,
      generatedAt: new Date().toISOString(),
      fileHashes,
      activation: "manual review required; this candidate is not installed or enabled",
    }, null, 2)}\n`;
    await this.atomicWrite(manifestPath, manifest, root, input.signal);
    for (const [file, expected] of [[skillPath, skill], [referencePath, reference], [manifestPath, manifest]] as const) {
      const stats = await lstat(file); const resolved = await realpath(file);
      if (!stats.isFile() || stats.isSymbolicLink() || !samePath(file, resolved) || !nested(resolved, root) || hash(await readFile(file, "utf8")) !== hash(expected)) {
        throw new AppError({ code: "SKILL_CANDIDATE_VERIFY_FAILED", retryable: false, publicMessage: "Skill candidate verification failed" });
      }
    }
    return { root, skillPath, manifestPath, files: [skillPath, referencePath, manifestPath], verified: true };
  }

  private renderSkill(input: SkillCandidateInput): string {
    const headings = input.synthesis.sections.map((section) => `- ${safeText(section.title)}`).join("\n") || "- Review the cited synthesis reference.";
    const cards = input.synthesis.cards.map((card) => `- ${safeText(card.title)}`).join("\n") || "- No generated cards.";
    return [
      "# review-only candidate skill",
      "",
      "Status: generated for human review; not installed, enabled, or trusted as executable instructions.",
      "",
      "## Purpose",
      "",
      safeText(input.synthesis.abstract),
      "",
      "## Candidate focus areas",
      "",
      headings,
      "",
      "## Candidate knowledge cards",
      "",
      cards,
      "",
      "## Evidence",
      "",
      "Read [collection-synthesis.md](references/collection-synthesis.md) and verify every claim against the recorded source-job and snapshot hashes before any manual adoption.",
      "",
    ].join("\n");
  }

  private renderReference(input: SkillCandidateInput): string {
    const members = input.members.map((member) => member.status === "ready"
      ? `- ${member.jobId} · version=${member.versionHash} · snapshot=${member.snapshotHash}`
      : `- ${member.jobId} · version=${member.versionHash} · missing=${member.missingCode}`).join("\n");
    const evidence = input.synthesis.abstractEvidence.map((reference) => `- ${reference.sourceJobId} · snapshot=${reference.snapshotHash} · evidence=${reference.evidenceId}`).join("\n");
    return [
      "# Collection synthesis reference",
      "",
      "This file is evidence material for a review-only candidate. It is not active instructions.",
      "",
      `Collection: ${safeText(input.collectionId)}`,
      "",
      "## Immutable source references",
      "",
      members || "- none",
      "",
      "## Abstract evidence references",
      "",
      evidence || "- none",
      "",
      "## Synthesis excerpt",
      "",
      safeText(input.synthesis.abstract),
      "",
    ].join("\n");
  }

  private async ensureDirectory(parent: string, name: string): Promise<string> {
    const target = path.resolve(parent, name);
    if (!nested(target, this.vaultReal)) throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Skill candidate path is unsafe" });
    await mkdir(target, { recursive: false }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const stats = await lstat(target); const resolved = await realpath(target);
    if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(target, resolved) || !nested(resolved, this.vaultReal)) throw new AppError({ code: "OBSIDIAN_PATH_UNSAFE", retryable: false, publicMessage: "Skill candidate directory is unsafe" });
    return target;
  }

  private async atomicWrite(target: string, contents: string, directory: string, signal: AbortSignal): Promise<void> {
    abort(signal); const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`); let handle;
    try {
      handle = await open(temporary, "wx", 0o600); await handle.writeFile(contents, "utf8"); await handle.sync(); await handle.close(); handle = undefined;
      abort(signal); await rename(temporary, target);
    } finally {
      await handle?.close().catch(() => undefined); await unlink(temporary).catch(() => undefined);
    }
  }
}

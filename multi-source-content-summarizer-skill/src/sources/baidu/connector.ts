import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AcquiredSource, AdapterInput, SourceConnector, SourceDescriptor } from "../../domain/contracts.js";
import { AppError } from "../../domain/errors.js";
import { BaiduClient, type BaiduFile, type BaiduFileReference } from "./client.js";

export type BaiduNoteStrategy = "original" | "exported" | "regenerate";
export interface BaiduAcquiredSource extends AcquiredSource { noteStrategy: BaiduNoteStrategy; notePath?: string; }
interface ConnectorOptions { client: BaiduClient; noteSuffixes?: readonly string[]; explicitNotePath?: string; }
const allowedNotes = new Set([".md", ".txt", ".pdf", ".docx"]);
function failure(code: string, message: string): AppError { return new AppError({ code, retryable: false, publicMessage: message }); }
function parseSource(source: string): BaiduFileReference {
  if (source.startsWith("baidu:path:")) { const value = source.slice(11); const normalized = path.posix.normalize(value); if (!value.startsWith("/") || value !== normalized || value.includes("\0")) throw failure("BAIDU_INPUT_INVALID", "Baidu source path is invalid"); return { path: value }; }
  if (source.startsWith("baidu:file:")) { const raw = source.slice(11); if (!/^\d{1,16}$/.test(raw)) throw failure("BAIDU_INPUT_INVALID", "Baidu source file ID is invalid"); const fileId = Number(raw); if (!Number.isSafeInteger(fileId)) throw failure("BAIDU_INPUT_INVALID", "Baidu source file ID is invalid"); return { fileId }; }
  throw failure("BAIDU_INPUT_INVALID", "Baidu source must use baidu:path: or baidu:file:");
}
function mediaType(file: BaiduFile): SourceDescriptor["media"] { const extension = path.posix.extname(file.name).toLowerCase(); if ([".mp3", ".wav", ".m4a", ".aac", ".flac"].includes(extension)) return "audio"; if ([".md", ".txt", ".pdf", ".docx"].includes(extension)) return "text"; return "video"; }
function descriptor(file: BaiduFile): SourceDescriptor { return { kind: "baidu", contentId: String(file.fsId), title: file.name, canProcess: true, media: mediaType(file) }; }

export class BaiduConnector implements SourceConnector {
  private readonly suffixes: readonly string[];
  constructor(private readonly options: ConnectorOptions) {
    this.suffixes = options.noteSuffixes ?? [".md", ".txt", ".pdf", ".docx"];
    if (this.suffixes.some((suffix) => !allowedNotes.has(suffix.toLowerCase()))) throw failure("BAIDU_NOTE_UNSUPPORTED", "Baidu note extension is unsupported");
    if (options.explicitNotePath) this.validateExplicitNote(options.explicitNotePath);
  }
  async inspect(input: AdapterInput): Promise<SourceDescriptor> { const file = await this.options.client.findFile(parseSource(input.source), input.signal); return descriptor(file); }
  async acquire(input: AdapterInput, targetDir: string): Promise<BaiduAcquiredSource> {
    const media = await this.options.client.findFile(parseSource(input.source), input.signal); const mediaPath = await this.options.client.download(media, targetDir, input.signal); const files = [mediaPath];
    let note: BaiduFile | undefined; let noteStrategy: BaiduNoteStrategy = "regenerate";
    if (this.options.explicitNotePath) { note = await this.options.client.findFile({ path: this.options.explicitNotePath }, input.signal); noteStrategy = "exported"; }
    else { const directory = path.posix.dirname(media.path); const stem = path.posix.basename(media.path, path.posix.extname(media.path)); const candidates = await this.options.client.listDirectory(directory, input.signal); note = candidates.find((candidate) => path.posix.dirname(candidate.path) === directory && this.suffixes.some((suffix) => candidate.name === `${stem}${suffix}`)); if (note) noteStrategy = "original"; }
    let notePath: string | undefined; let text: string | undefined;
    if (note) { notePath = await this.options.client.download(note, targetDir, input.signal); files.push(notePath); const extension = path.extname(notePath).toLowerCase(); if (extension === ".md" || extension === ".txt") text = await readFile(notePath, "utf8"); }
    return { descriptor: descriptor(media), files, ...(text !== undefined ? { text } : {}), noteStrategy, ...(notePath ? { notePath } : {}) };
  }
  private validateExplicitNote(value: string): void { const normalized = path.posix.normalize(value); if (!value.startsWith("/") || normalized !== value || !allowedNotes.has(path.posix.extname(value).toLowerCase())) throw failure("BAIDU_NOTE_UNSUPPORTED", "Baidu explicit note must be a supported Netdisk path"); }
}

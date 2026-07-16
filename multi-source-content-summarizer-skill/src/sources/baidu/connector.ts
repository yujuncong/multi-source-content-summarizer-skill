import { createReadStream } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AcquiredSource, AcquisitionArtifact, AdapterInput, SourceConnector, SourceDescriptor } from "../../domain/contracts.js";
import { AppError } from "../../domain/errors.js";
import { extractDocumentText, type DocumentLimits } from "../documents.js";
import { BaiduClient, type BaiduFile, type BaiduFileReference } from "./client.js";

export type BaiduNoteStrategy = "original" | "exported" | "regenerate";
export interface BaiduAcquiredSource extends AcquiredSource { noteStrategy: BaiduNoteStrategy; notePath?: string; }
interface ConnectorOptions { client: BaiduClient; noteSuffixes?: readonly string[]; explicitNotePath?: string; maxTextNoteBytes?: number; documentLimits?: DocumentLimits; extractDocument?: typeof extractDocumentText; }
const allowedNotes = new Set([".md", ".txt", ".pdf", ".docx"]);
function failure(code: string, message: string): AppError { return new AppError({ code, retryable: false, publicMessage: message }); }
function parseSource(source: string): BaiduFileReference {
  if (source.startsWith("baidu:path:")) { const value = source.slice(11); const normalized = path.posix.normalize(value); if (!value.startsWith("/") || value !== normalized || value.includes("\0")) throw failure("BAIDU_INPUT_INVALID", "Baidu source path is invalid"); return { path: value }; }
  if (source.startsWith("baidu:file:")) { const raw = source.slice(11); if (!/^\d{1,16}$/.test(raw)) throw failure("BAIDU_INPUT_INVALID", "Baidu source file ID is invalid"); const fileId = Number(raw); if (!Number.isSafeInteger(fileId)) throw failure("BAIDU_INPUT_INVALID", "Baidu source file ID is invalid"); return { fileId }; }
  throw failure("BAIDU_INPUT_INVALID", "Baidu source must use baidu:path: or baidu:file:");
}
function mediaType(file: BaiduFile): SourceDescriptor["media"] { const extension = path.posix.extname(file.name).toLowerCase(); if ([".mp3", ".wav", ".m4a", ".aac", ".flac"].includes(extension)) return "audio"; if ([".md", ".txt", ".pdf", ".docx"].includes(extension)) return "text"; return "video"; }
function descriptor(file: BaiduFile): SourceDescriptor { return { kind: "baidu", contentId: String(file.fsId), title: file.name, canonicalUrl: "https://pan.baidu.com/disk/main", canProcess: true, media: mediaType(file), version: { id: String(file.fsId), sizeBytes: file.size, ...(file.md5 ? { hash: file.md5 } : {}) } }; }

export class BaiduConnector implements SourceConnector {
  private readonly suffixes: readonly string[]; private readonly maxTextNoteBytes: number;
  constructor(private readonly options: ConnectorOptions) {
    this.suffixes = (options.noteSuffixes ?? [".md", ".txt", ".pdf", ".docx"]).map((suffix) => suffix.toLowerCase());
    if (this.suffixes.some((suffix) => !allowedNotes.has(suffix))) throw failure("BAIDU_NOTE_UNSUPPORTED", "Baidu note extension is unsupported");
    this.maxTextNoteBytes = options.maxTextNoteBytes ?? 16 * 1024 * 1024; if (!Number.isFinite(this.maxTextNoteBytes) || !Number.isInteger(this.maxTextNoteBytes) || this.maxTextNoteBytes < 1 || this.maxTextNoteBytes > 100 * 1024 * 1024) throw failure("BAIDU_CONFIG_INVALID", "Baidu text note safety limit is invalid");
    if (options.explicitNotePath) this.validateExplicitNote(options.explicitNotePath);
  }
  async inspect(input: AdapterInput): Promise<SourceDescriptor> { const file = await this.options.client.findFile(parseSource(input.source), input.signal); return descriptor(file); }
  async acquire(input: AdapterInput, targetDir: string): Promise<BaiduAcquiredSource> {
    const media = await this.options.client.findFile(parseSource(input.source), input.signal); const mediaPath = await this.options.client.download(media, targetDir, input.signal); const files = [mediaPath]; const artifacts: AcquisitionArtifact[] = [];
    const mediaExtension = path.posix.extname(media.name).toLowerCase();
    if ([".pdf", ".docx"].includes(mediaExtension)) { const format = mediaExtension.slice(1) as "pdf" | "docx"; const text = await (this.options.extractDocument ?? extractDocumentText)(mediaPath, format, this.options.documentLimits); artifacts.push({ kind: "document", path: mediaPath, format, provenance: "original" }, { kind: "text", text, path: mediaPath, provenance: "original" }); }
    else if ([".md", ".txt"].includes(mediaExtension)) artifacts.push({ kind: "text", text: await this.readTextNote(mediaPath, input.signal), path: mediaPath, provenance: "original" });
    else artifacts.push({ kind: "media", path: mediaPath, mediaType: mediaType(media) === "audio" ? "audio" : "video", screenshotAuthorized: true });
    let note: BaiduFile | undefined; let noteStrategy: BaiduNoteStrategy = "regenerate";
    if (mediaType(media) !== "text") {
      if (this.options.explicitNotePath) { note = await this.options.client.findFile({ path: this.options.explicitNotePath }, input.signal); noteStrategy = "exported"; }
      else { const directory = path.posix.dirname(media.path); const stem = path.posix.basename(media.path, path.posix.extname(media.path)); const candidates = await this.options.client.listDirectory(directory, input.signal); note = candidates.find((candidate) => path.posix.dirname(candidate.path) === directory && this.suffixes.some((suffix) => candidate.name.toLowerCase() === `${stem}${suffix}`.toLowerCase())); if (note) noteStrategy = "original"; }
    }
    let notePath: string | undefined; let text: string | undefined;
    if (note) { const extension = path.posix.extname(note.name).toLowerCase(); if ((extension === ".md" || extension === ".txt") && note.size > this.maxTextNoteBytes) throw failure("BAIDU_NOTE_TOO_LARGE", "Baidu text note exceeds its safe size limit"); notePath = await this.options.client.download(note, targetDir, input.signal); files.push(notePath); const provenance = noteStrategy === "exported" ? "exported" as const : "original" as const; if (extension === ".md" || extension === ".txt") { text = await this.readTextNote(notePath, input.signal); artifacts.push({ kind: "text", text, path: notePath, provenance }); } else { const format = extension.slice(1) as "pdf" | "docx"; text = await (this.options.extractDocument ?? extractDocumentText)(notePath, format, this.options.documentLimits); artifacts.push({ kind: "document", path: notePath, format, provenance }, { kind: "text", text, path: notePath, provenance }); } }
    return { descriptor: descriptor(media), files, artifacts, ...(text !== undefined ? { text } : {}), noteStrategy, ...(notePath ? { notePath } : {}) };
  }
  private validateExplicitNote(value: string): void { const normalized = path.posix.normalize(value); if (!value.startsWith("/") || normalized !== value || !allowedNotes.has(path.posix.extname(value).toLowerCase())) throw failure("BAIDU_NOTE_UNSUPPORTED", "Baidu explicit note must be a supported Netdisk path"); }
  private async readTextNote(file: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw failure("BAIDU_ABORTED", "Baidu note acquisition was cancelled"); const stream = createReadStream(file, { highWaterMark: Math.min(64 * 1024, this.maxTextNoteBytes) }); const decoder = new StringDecoder("utf8"); let bytes = 0; let text = "";
    const abort = () => stream.destroy(failure("BAIDU_ABORTED", "Baidu note acquisition was cancelled")); signal.addEventListener("abort", abort, { once: true });
    try { for await (const chunk of stream) { bytes += chunk.length; if (bytes > this.maxTextNoteBytes) { stream.destroy(); throw failure("BAIDU_NOTE_TOO_LARGE", "Baidu text note exceeds its safe size limit"); } text += decoder.write(chunk); } return text + decoder.end(); }
    catch (cause) { if (cause instanceof AppError) throw cause; throw failure("BAIDU_NOTE_READ_FAILED", "Baidu text note could not be read"); }
    finally { signal.removeEventListener("abort", abort); stream.destroy(); }
  }
}

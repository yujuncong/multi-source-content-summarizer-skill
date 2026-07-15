import { link, lstat, readdir, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AcquiredSource, AdapterInput, SourceConnector, SourceDescriptor } from "../../domain/contracts.js";
import { AppError } from "../../domain/errors.js";
import type { ProcessRunner } from "../process-runner.js";

interface BilibiliOptions { runner: ProcessRunner; fetch?: typeof globalThis.fetch; authenticatedMode?: boolean; cookiesFile?: string; maxMediaBytes?: number; timeoutMs?: number; maxMetadataBytes?: number; }
const metadataSchema = z.object({ id: z.string().min(1).max(128), title: z.string().min(1).max(4096), uploader: z.string().max(1024).optional(), webpage_url: z.string().url().optional(), duration: z.number().nonnegative().finite().optional(), filesize: z.number().int().nonnegative().optional(), filesize_approx: z.number().int().nonnegative().optional(), availability: z.string().max(128).optional(), subtitles: z.record(z.string(), z.array(z.object({ url: z.string().url().optional(), ext: z.string().optional() }).passthrough())).optional(), automatic_captions: z.record(z.string(), z.array(z.object({ url: z.string().url().optional(), ext: z.string().optional() }).passthrough())).optional(), _has_drm: z.boolean().optional(), is_live: z.boolean().optional() }).passthrough();
const allowedHosts = new Set(["bilibili.com", "www.bilibili.com"]);
function failure(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }
function trustedUrl(value: string, allowShort = true): URL {
  let url: URL; try { url = new URL(value); } catch { throw failure("BILIBILI_URL_UNSAFE", "Bilibili URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || (!allowedHosts.has(url.hostname.toLowerCase()) && !(allowShort && url.hostname.toLowerCase() === "b23.tv"))) throw failure("BILIBILI_URL_UNSAFE", "Bilibili URL is not allowed");
  return url;
}
function descriptor(metadata: z.infer<typeof metadataSchema>): SourceDescriptor { let canonicalUrl = `https://www.bilibili.com/video/${encodeURIComponent(metadata.id)}`; if (metadata.webpage_url) { const canonical = trustedUrl(metadata.webpage_url, false); canonical.search = ""; canonical.hash = ""; canonicalUrl = canonical.toString(); } return { kind: "bilibili", contentId: metadata.id, title: metadata.title, ...(metadata.uploader ? { author: metadata.uploader } : {}), canonicalUrl, canProcess: true, media: "video" }; }
function policy(metadata: z.infer<typeof metadataSchema>): void {
  const availability = metadata.availability?.toLowerCase() ?? "public";
  if (metadata._has_drm || metadata.is_live || !["public", "needs_subscription"].includes(availability) || availability === "needs_subscription") throw failure("BILIBILI_POLICY_BLOCKED", "Bilibili content is not publicly processable");
}
function interactive(stderr: string): boolean { return /captcha|sign in|log[ -]?in|not a bot|verify.{0,20}human|付费|登录/i.test(stderr); }

export class BilibiliConnector implements SourceConnector {
  private readonly maxMediaBytes: number; private readonly timeoutMs: number; private readonly maxMetadataBytes: number;
  constructor(private readonly options: BilibiliOptions) {
    this.maxMediaBytes = options.maxMediaBytes ?? 4 * 1024 * 1024 * 1024; this.timeoutMs = options.timeoutMs ?? 180_000; this.maxMetadataBytes = options.maxMetadataBytes ?? 2 * 1024 * 1024;
    if (options.cookiesFile && !options.authenticatedMode) throw failure("BILIBILI_CONFIG_INVALID", "Bilibili cookies require explicit authenticated mode");
    if (![this.maxMediaBytes, this.timeoutMs, this.maxMetadataBytes].every((value) => Number.isSafeInteger(value) && value > 0)) throw failure("BILIBILI_CONFIG_INVALID", "Bilibili safety limits are invalid");
  }
  async inspect(input: AdapterInput): Promise<SourceDescriptor> { const { metadata } = await this.inspectMetadata(input); return descriptor(metadata); }
  async acquire(input: AdapterInput, targetDir: string): Promise<AcquiredSource> {
    const directory = await this.safeDirectory(targetDir); const { metadata, url } = await this.inspectMetadata(input); const sourceDescriptor = descriptor(metadata);
    const common = this.commonArgs(); const hasSubtitles = Object.keys(metadata.subtitles ?? {}).length > 0 || Object.keys(metadata.automatic_captions ?? {}).length > 0;
    if (hasSubtitles) {
      const before = new Set(await readdir(directory));
      const output = path.join(directory, `${metadata.id}.%(ext)s`);
      try { const result = await this.options.runner.run("yt-dlp", [...common, "--write-subs", "--write-auto-subs", "--sub-langs", "all,-live_chat", "--sub-format", "vtt/srt/best", "--skip-download", "--output", output, url], { cwd: directory, signal: input.signal, timeoutMs: this.timeoutMs, maxOutputBytes: this.maxMetadataBytes }); this.checkResult(result); }
      catch (cause) { await this.cleanupNew(directory, before, metadata.id); if (cause instanceof AppError) throw cause; throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili processing failed", true); }
      const names = (await readdir(directory)).filter((name) => !before.has(name) && name.startsWith(`${metadata.id}.`) && /\.(vtt|srt)$/i.test(name));
      if (names.length === 0) { await this.cleanupNew(directory, before, metadata.id); throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili subtitles were not produced", true); }
      const files = names.map((name) => path.join(directory, name));
      try { let total = 0; for (const file of files) { const stats = await lstat(file); total += stats.size; if (!stats.isFile() || stats.isSymbolicLink() || total > this.maxMetadataBytes) throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili subtitle output was unsafe"); } const text = (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n\n"); return { descriptor: sourceDescriptor, files, text }; }
      catch (cause) { await this.cleanupNew(directory, before, metadata.id); if (cause instanceof AppError) throw cause; throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili subtitle output was unsafe"); }
    }
    const expected = metadata.filesize ?? metadata.filesize_approx; if (expected === undefined || expected > this.maxMediaBytes) throw failure("BILIBILI_SIZE_UNVERIFIED", "Bilibili media size is unavailable or exceeds the limit");
    const before = new Set(await readdir(directory));
    const partialTemplate = path.join(directory, `${metadata.id}.%(ext)s.partial`);
    try { const result = await this.options.runner.run("yt-dlp", [...common, "--max-filesize", String(this.maxMediaBytes), "--no-part", "--format", "bestvideo*+bestaudio/best", "--output", partialTemplate, url], { cwd: directory, signal: input.signal, timeoutMs: this.timeoutMs, maxOutputBytes: this.maxMetadataBytes }); this.checkResult(result); }
    catch (cause) { await this.cleanupNew(directory, before, metadata.id); if (cause instanceof AppError) throw cause; throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili processing failed", true); }
    const partials = (await readdir(directory)).filter((name) => !before.has(name) && name.startsWith(`${metadata.id}.`) && name.endsWith(".partial")); if (partials.length !== 1) { await this.cleanupNew(directory, before, metadata.id); throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili media was not produced", true); }
    const partial = path.join(directory, partials[0]!); const final = partial.slice(0, -8); try { const stats = await lstat(partial); if (!stats.isFile() || stats.isSymbolicLink() || stats.size > this.maxMediaBytes || (metadata.filesize !== undefined && stats.size !== metadata.filesize)) throw failure("BILIBILI_SIZE_UNVERIFIED", "Bilibili media size validation failed"); await link(partial, final); await unlink(partial); } catch (cause) { await this.cleanupNew(directory, before, metadata.id); if (cause instanceof AppError) throw cause; throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili media could not be published safely"); }
    return { descriptor: sourceDescriptor, files: [final] };
  }
  private commonArgs(): string[] { return ["--no-config-locations", "--ignore-config", "--no-playlist", "--no-write-playlist-metafiles", "--no-write-info-json", ...(this.options.cookiesFile ? ["--cookies", this.options.cookiesFile] : [])]; }
  private async inspectMetadata(input: AdapterInput): Promise<{ metadata: z.infer<typeof metadataSchema>; url: string }> {
    const url = await this.resolveUrl(input.source, input.signal); const result = await this.options.runner.run("yt-dlp", [...this.commonArgs(), "--dump-single-json", "--skip-download", url], { signal: input.signal, timeoutMs: this.timeoutMs, maxOutputBytes: this.maxMetadataBytes }); this.checkResult(result);
    if (Buffer.byteLength(result.stdout) > this.maxMetadataBytes) throw failure("BILIBILI_RESPONSE_INVALID", "Bilibili metadata exceeded its safety limit"); let raw: unknown; try { raw = JSON.parse(result.stdout); } catch { if (interactive(`${result.stdout}\n${result.stderr}`)) throw failure("BILIBILI_POLICY_BLOCKED", "Bilibili content requires interactive access"); throw failure("BILIBILI_RESPONSE_INVALID", "Bilibili metadata was invalid"); } const parsed = metadataSchema.safeParse(raw); if (!parsed.success) throw failure("BILIBILI_RESPONSE_INVALID", "Bilibili metadata was invalid"); policy(parsed.data); return { metadata: parsed.data, url };
  }
  private checkResult(result: { code: number; stderr: string }): void { if (result.code === 0) return; if (interactive(result.stderr)) throw failure("BILIBILI_POLICY_BLOCKED", "Bilibili content requires interactive access"); throw failure("BILIBILI_ACQUIRE_FAILED", "Bilibili processing failed", true); }
  private async resolveUrl(source: string, signal: AbortSignal): Promise<string> { let url = trustedUrl(source); if (url.hostname !== "b23.tv") return url.toString(); if (!this.options.fetch) throw failure("BILIBILI_URL_UNSAFE", "Bilibili short URL cannot be safely expanded"); for (let index = 0; index < 3; index += 1) { let response: Response; try { response = await this.options.fetch(new Request(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) })); } catch { if (signal.aborted) throw failure("BILIBILI_ABORTED", "Bilibili request was cancelled"); throw failure("BILIBILI_URL_UNSAFE", "Bilibili short URL expansion failed"); } if (![301, 302, 303, 307, 308].includes(response.status)) throw failure("BILIBILI_URL_UNSAFE", "Bilibili short URL expansion failed"); const location = response.headers.get("location"); if (!location) throw failure("BILIBILI_URL_UNSAFE", "Bilibili short URL expansion failed"); url = trustedUrl(new URL(location, url).toString(), index < 2); if (url.hostname !== "b23.tv") return url.toString(); } throw failure("BILIBILI_URL_UNSAFE", "Bilibili short URL expansion exceeded its limit"); }
  private async cleanupNew(directory: string, before: ReadonlySet<string>, contentId: string): Promise<void> { const names = await readdir(directory).catch(() => []); await Promise.all(names.filter((name) => !before.has(name) && name.startsWith(`${contentId}.`)).map((name) => unlink(path.join(directory, name)).catch(() => undefined))); }
  private async safeDirectory(targetDir: string): Promise<string> { const lexical = path.resolve(targetDir); const [stats, resolved] = await Promise.all([lstat(lexical).catch(() => undefined), realpath(lexical).catch(() => undefined)]); if (!stats?.isDirectory() || stats.isSymbolicLink() || !resolved || path.resolve(resolved) !== lexical) throw failure("BILIBILI_PATH_UNSAFE", "Bilibili target must be a real directory"); return lexical; }
}

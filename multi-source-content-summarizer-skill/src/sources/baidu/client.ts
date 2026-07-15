import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";

export interface BaiduFile { fsId: number; path: string; name: string; size: number; md5?: string; dlink?: string; }
export type BaiduFileReference = { path: string; fileId?: never } | { fileId: number; path?: never };
interface ClientOptions { accessToken: string; fetch?: typeof globalThis.fetch; timeoutMs?: number; maxPages?: number; pageSize?: number; maxBytes?: number; maxRedirects?: number; raceHook?: (phase: "afterTargetCheck", target: string) => Promise<void>; }

const commonFile = { fs_id: z.number().int().nonnegative(), path: z.string().min(1).max(16_384), isdir: z.union([z.literal(0), z.literal(1)]), size: z.number().int().nonnegative(), md5: z.string().regex(/^[a-fA-F0-9]{32}$/).optional() };
const listFileSchema = z.object({ ...commonFile, server_filename: z.string().min(1).max(4_096) }).passthrough();
const metaFileSchema = z.object({ ...commonFile, filename: z.string().min(1).max(4_096), dlink: z.string().url() }).passthrough();
const listSchema = z.object({ errno: z.number().int(), list: z.array(listFileSchema).max(1_000) }).passthrough();
const metaSchema = z.object({ errno: z.number().int(), list: z.array(metaFileSchema).max(100) }).passthrough();
function error(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }
function mapListFile(file: z.infer<typeof listFileSchema>): BaiduFile { return { fsId: file.fs_id, path: file.path, name: file.server_filename, size: file.size, ...(file.md5 ? { md5: file.md5.toLowerCase() } : {}) }; }
function mapMetaFile(file: z.infer<typeof metaFileSchema>): BaiduFile { return { fsId: file.fs_id, path: file.path, name: file.filename, size: file.size, ...(file.md5 ? { md5: file.md5.toLowerCase() } : {}), dlink: file.dlink }; }
function safePath(value: string): string { const normalized = path.posix.normalize(value); if (!value.startsWith("/") || normalized !== value || value.includes("\0")) throw error("BAIDU_INPUT_INVALID", "Baidu Netdisk path is invalid"); return normalized; }
function sameIdentity(left: { dev: number; ino: number }, right: { dev: number; ino: number }): boolean { return left.dev === right.dev && left.ino === right.ino; }
function validOption(value: number, minimum: number, maximum: number): boolean { return Number.isFinite(value) && Number.isInteger(value) && value >= minimum && value <= maximum; }

export class BaiduClient {
  private readonly fetch: typeof globalThis.fetch; private readonly timeoutMs: number; private readonly maxPages: number; private readonly pageSize: number; private readonly maxBytes: number; private readonly maxRedirects: number; private readonly allowedHosts: readonly string[];
  constructor(private readonly options: ClientOptions) {
    if (!options.accessToken.trim()) throw error("BAIDU_CONFIG_INVALID", "Baidu access token is required");
    this.fetch = options.fetch ?? globalThis.fetch; this.timeoutMs = options.timeoutMs ?? 30_000; this.maxPages = options.maxPages ?? 20; this.pageSize = options.pageSize ?? 100; this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024 * 1024; this.maxRedirects = options.maxRedirects ?? 5;
    if (!validOption(this.timeoutMs, 100, 300_000) || !validOption(this.maxPages, 1, 1_000) || !validOption(this.pageSize, 1, 1_000) || !validOption(this.maxBytes, 1, 1024 ** 4) || !validOption(this.maxRedirects, 0, 10)) throw error("BAIDU_CONFIG_INVALID", "Baidu client safety limit is invalid");
    this.allowedHosts = ["d.pcs.baidu.com", "c.pcs.baidu.com", "download.baidupcs.com", ".baidupcs.com"];
  }

  async findFile(reference: BaiduFileReference, signal: AbortSignal): Promise<BaiduFile> {
    if ("fileId" in reference) {
      const fileId = reference.fileId;
      if (fileId === undefined || !Number.isSafeInteger(fileId) || fileId < 0) throw error("BAIDU_INPUT_INVALID", "Baidu file ID is invalid");
      const url = new URL("https://pan.baidu.com/rest/2.0/xpan/multimedia"); url.searchParams.set("method", "filemetas"); url.searchParams.set("fsids", JSON.stringify([fileId])); url.searchParams.set("dlink", "1");
      const data = await this.api(url, { method: "GET" }, metaSchema, signal);
      const exact = data.list.find((file) => file.fs_id === fileId && file.isdir === 0);
      if (!exact) throw error("BAIDU_FILE_NOT_FOUND", "Baidu Netdisk file was not found");
      return mapMetaFile(exact);
    }
    const wanted = safePath(reference.path); const directory = path.posix.dirname(wanted); let start = 0; const seenPages = new Set<string>();
    for (let page = 0; page < this.maxPages; page += 1) {
      const url = new URL("https://pan.baidu.com/rest/2.0/xpan/file"); url.searchParams.set("method", "list"); url.searchParams.set("dir", directory); url.searchParams.set("start", String(start)); url.searchParams.set("limit", String(this.pageSize));
      const data = await this.api(url, { method: "GET" }, listSchema, signal);
      const fingerprint = data.list.map((file) => `${file.fs_id}:${file.path}`).join("\n"); if (seenPages.has(fingerprint)) throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination response was invalid"); seenPages.add(fingerprint);
      const exact = data.list.find((file) => file.path === wanted && file.isdir === 0); if (exact) return mapListFile(exact);
      if (data.list.length === 0 || data.list.length < this.pageSize) throw error("BAIDU_FILE_NOT_FOUND", "Baidu Netdisk file was not found");
      if (start > Number.MAX_SAFE_INTEGER - data.list.length) throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination response was invalid");
      start += data.list.length;
    }
    throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination limit was exceeded");
  }

  async listDirectory(directory: string, signal: AbortSignal): Promise<BaiduFile[]> {
    const wanted = safePath(directory); const files: BaiduFile[] = []; let start = 0; const seenPages = new Set<string>();
    for (let page = 0; page < this.maxPages; page += 1) {
      const url = new URL("https://pan.baidu.com/rest/2.0/xpan/file"); url.searchParams.set("method", "list"); url.searchParams.set("dir", wanted); url.searchParams.set("start", String(start)); url.searchParams.set("limit", String(this.pageSize));
      const data = await this.api(url, { method: "GET" }, listSchema, signal); const fingerprint = data.list.map((file) => `${file.fs_id}:${file.path}`).join("\n"); if (seenPages.has(fingerprint)) throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination response was invalid"); seenPages.add(fingerprint); files.push(...data.list.filter((file) => file.isdir === 0).map(mapListFile));
      if (data.list.length === 0 || data.list.length < this.pageSize) return files;
      if (start > Number.MAX_SAFE_INTEGER - data.list.length) throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination response was invalid"); start += data.list.length;
    }
    throw error("BAIDU_PAGINATION_INVALID", "Baidu Netdisk pagination limit was exceeded");
  }

  async download(file: BaiduFile, targetDir: string, signal: AbortSignal): Promise<string> {
    const directoryStats = await lstat(targetDir).catch(() => undefined); const directoryReal = await realpath(targetDir).catch(() => undefined); const lexical = path.resolve(targetDir);
    if (!directoryStats?.isDirectory() || directoryStats.isSymbolicLink() || !directoryReal || path.resolve(directoryReal) !== lexical) throw error("BAIDU_PATH_UNSAFE", "Baidu download target must be a real directory");
    const fresh = file.dlink ? file : await this.metadataWithLink(file.fsId, signal); if (!fresh.dlink) throw error("BAIDU_LINK_EXPIRED", "Baidu download link is unavailable", true);
    const safeName = path.basename(fresh.name); if (safeName !== fresh.name || !safeName || safeName.length > 255 || /[\u0000-\u001f<>:"/\\|?*]/.test(safeName)) throw error("BAIDU_PATH_UNSAFE", "Baidu download filename is unsafe");
    const target = path.join(lexical, safeName); const partial = path.join(lexical, `.${safeName}.${randomUUID()}.partial`); let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await lstat(target).then(() => { throw error("BAIDU_PATH_UNSAFE", "Baidu download target already exists"); }, (cause: NodeJS.ErrnoException) => { if (cause.code !== "ENOENT") throw cause; });
      handle = await open(partial, "wx", 0o600); const response = await this.followDownload(fresh.dlink, signal);
      const declaredRaw = response.headers.get("content-length"); const declared = declaredRaw === null ? undefined : Number(declaredRaw);
      if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0 || declared > this.maxBytes || declared !== fresh.size)) throw error("BAIDU_DOWNLOAD_INVALID", "Baidu download size validation failed");
      if (!response.body) throw error("BAIDU_DOWNLOAD_INVALID", "Baidu download returned no content");
      const hash = createHash("md5"); let received = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) { if (signal.aborted) throw error("BAIDU_ABORTED", "Baidu download was cancelled"); received += chunk.byteLength; if (received > this.maxBytes || received > fresh.size) throw error("BAIDU_DOWNLOAD_INVALID", "Baidu download size validation failed"); hash.update(chunk); await handle.writeFile(chunk); }
      if (received !== fresh.size || (declared !== undefined && received !== declared)) throw error("BAIDU_DOWNLOAD_INVALID", "Baidu download size validation failed");
      if (fresh.md5 && hash.digest("hex") !== fresh.md5) throw error("BAIDU_DOWNLOAD_INVALID", "Baidu download hash validation failed");
      await handle.sync(); await handle.close(); handle = undefined;
      const afterStats = await lstat(targetDir); const afterReal = await realpath(targetDir); if (afterStats.isSymbolicLink() || afterReal !== directoryReal || !sameIdentity(directoryStats, afterStats)) throw error("BAIDU_PATH_RACE", "Baidu download target changed during acquisition");
      await lstat(target).then(() => { throw error("BAIDU_PATH_RACE", "Baidu download target changed during acquisition"); }, (cause: NodeJS.ErrnoException) => { if (cause.code !== "ENOENT") throw cause; });
      await this.options.raceHook?.("afterTargetCheck", target);
      const finalStats = await lstat(targetDir); const finalReal = await realpath(targetDir); if (finalStats.isSymbolicLink() || finalReal !== directoryReal || !sameIdentity(directoryStats, finalStats)) throw error("BAIDU_PATH_RACE", "Baidu download target changed during acquisition");
      try { await link(partial, target); } catch (cause) { if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw error("BAIDU_PATH_RACE", "Baidu download target changed during acquisition"); throw cause; }
      try { await unlink(partial); } catch { await unlink(target).catch(() => undefined); throw error("BAIDU_DOWNLOAD_FAILED", "Baidu download could not be published safely"); }
      return target;
    } catch (cause) {
      await handle?.close().catch(() => undefined);
      const cleanupStats = await lstat(targetDir).catch(() => undefined); const cleanupReal = await realpath(targetDir).catch(() => undefined); if (cleanupStats && cleanupReal === directoryReal && !cleanupStats.isSymbolicLink() && sameIdentity(directoryStats, cleanupStats)) await unlink(partial).catch(() => undefined);
      if (cause instanceof AppError) throw cause; if (signal.aborted) throw error("BAIDU_ABORTED", "Baidu download was cancelled"); throw error("BAIDU_DOWNLOAD_FAILED", "Baidu download failed", true);
    }
  }

  private async metadataWithLink(fileId: number, signal: AbortSignal): Promise<BaiduFile> {
    const url = new URL("https://pan.baidu.com/rest/2.0/xpan/multimedia"); url.searchParams.set("method", "filemetas"); url.searchParams.set("fsids", JSON.stringify([fileId])); url.searchParams.set("dlink", "1"); const data = await this.api(url, { method: "GET" }, metaSchema, signal); const exact = data.list.find((file) => file.fs_id === fileId && file.isdir === 0); if (!exact) throw error("BAIDU_FILE_NOT_FOUND", "Baidu Netdisk file was not found"); return mapMetaFile(exact);
  }

  private async api<T extends z.ZodTypeAny>(urlInput: string | URL, init: RequestInit, schema: T, signal: AbortSignal): Promise<z.output<T>> {
    const url = new URL(urlInput); url.searchParams.set("access_token", this.options.accessToken); let response: Response;
    try { response = await this.fetch(new Request(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) })); }
    catch { if (signal.aborted) throw error("BAIDU_ABORTED", "Baidu request was cancelled"); throw error("BAIDU_API_FAILED", "Baidu Netdisk request failed", true); }
    if (!response.ok) throw error("BAIDU_API_FAILED", "Baidu Netdisk request failed", response.status === 429 || response.status >= 500); let raw: unknown;
    try { raw = await response.json(); } catch { throw error("BAIDU_RESPONSE_INVALID", "Baidu Netdisk returned an invalid response"); }
    const envelope = z.object({ errno: z.number().int() }).passthrough().safeParse(raw); if (!envelope.success) throw error("BAIDU_RESPONSE_INVALID", "Baidu Netdisk returned an invalid response"); if (envelope.data.errno !== 0) throw error("BAIDU_API_FAILED", "Baidu Netdisk request failed");
    const parsed = schema.safeParse(raw); if (!parsed.success) throw error("BAIDU_RESPONSE_INVALID", "Baidu Netdisk returned an invalid response"); return parsed.data;
  }

  private trusted(url: URL): boolean { return url.protocol === "https:" && (url.port === "" || url.port === "443") && !url.username && !url.password && this.allowedHosts.some((host) => host.startsWith(".") ? url.hostname.endsWith(host) && url.hostname.length > host.length : url.hostname === host); }
  private async followDownload(initial: string, signal: AbortSignal): Promise<Response> {
    let url: URL; try { url = new URL(initial); url.searchParams.set("access_token", this.options.accessToken); } catch { throw error("BAIDU_LINK_EXPIRED", "Baidu download link is unavailable", true); }
    for (let redirects = 0; redirects <= this.maxRedirects; redirects += 1) {
      if (!this.trusted(url)) throw error("BAIDU_REDIRECT_UNSAFE", "Baidu download redirect was rejected"); let response: Response;
      try { response = await this.fetch(new Request(url, { method: "GET", headers: { "user-agent": "pan.baidu.com" }, redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) })); }
      catch { if (signal.aborted) throw error("BAIDU_ABORTED", "Baidu download was cancelled"); throw error("BAIDU_DOWNLOAD_FAILED", "Baidu download failed", true); }
      if ([301, 302, 303, 307, 308].includes(response.status)) { const location = response.headers.get("location"); if (!location || redirects === this.maxRedirects) throw error("BAIDU_REDIRECT_UNSAFE", "Baidu download redirect was rejected"); try { url = new URL(location, url); } catch { throw error("BAIDU_REDIRECT_UNSAFE", "Baidu download redirect was rejected"); } continue; }
      if ([401, 403, 404, 410].includes(response.status)) throw error("BAIDU_LINK_EXPIRED", "Baidu download link expired", true); if (!response.ok) throw error("BAIDU_DOWNLOAD_FAILED", "Baidu download failed", response.status === 429 || response.status >= 500); return response;
    }
    throw error("BAIDU_REDIRECT_UNSAFE", "Baidu download redirect was rejected");
  }
}

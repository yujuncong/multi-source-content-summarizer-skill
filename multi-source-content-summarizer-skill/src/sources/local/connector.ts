import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import type { AcquiredSource, AdapterInput, SourceConnector, SourceDescriptor } from "../../domain/contracts.js";
import { AppError } from "../../domain/errors.js";

const mediaExtensions = new Set([".mp4", ".mkv", ".webm", ".mov", ".m4v", ".mp3", ".wav", ".m4a", ".aac", ".flac"]);
function failure(code: string, message: string): AppError { return new AppError({ code, retryable: false, publicMessage: message }); }
async function hash(file: string): Promise<string> { return createHash("sha256").update(await readFile(file)).digest("hex"); }

export class LocalFileConnector implements SourceConnector {
  async inspect(input: AdapterInput): Promise<SourceDescriptor> {
    if (input.signal.aborted) throw failure("LOCAL_ABORTED", "Local-file processing was cancelled");
    if (!path.isAbsolute(input.source) || input.source.includes("\0")) throw failure("LOCAL_PATH_UNSAFE", "Local source must be an absolute regular file path");
    const lexical = path.resolve(input.source); let stats;
    try { stats = await lstat(lexical); } catch { throw failure("LOCAL_PATH_UNSAFE", "Local source must be an accessible regular file"); }
    const resolved = await realpath(lexical); const same = process.platform === "win32" ? lexical.toLowerCase() === resolved.toLowerCase() : lexical === resolved;
    if (!same || stats.isSymbolicLink() || !stats.isFile()) throw failure("LOCAL_PATH_UNSAFE", "Local source must be a real regular file, not a symlink or junction");
    const extension = path.extname(lexical).toLowerCase(); if (!mediaExtensions.has(extension)) throw failure("LOCAL_MEDIA_UNSUPPORTED", "Local source media extension is unsupported");
    const sha256 = await hash(lexical); const after = await lstat(lexical); if (after.dev !== stats.dev || after.ino !== stats.ino || after.size !== stats.size) throw failure("LOCAL_PATH_UNSAFE", "Local source changed during inspection");
    const audio = [".mp3", ".wav", ".m4a", ".aac", ".flac"].includes(extension);
    return { kind: "local", contentId: sha256, title: path.basename(lexical), canonicalUrl: `https://local.invalid/${sha256}`, canProcess: true, media: audio ? "audio" : "video", version: { hash: sha256, sizeBytes: stats.size } };
  }
  async acquire(input: AdapterInput, targetDir: string): Promise<AcquiredSource> {
    const descriptor = await this.inspect(input); const targetStats = await lstat(targetDir); const targetReal = await realpath(targetDir); const targetLexical = path.resolve(targetDir);
    if (!targetStats.isDirectory() || targetStats.isSymbolicLink() || targetReal !== targetLexical) throw failure("LOCAL_TARGET_UNSAFE", "Local job directory is unsafe");
    const extension = path.extname(input.source).toLowerCase(); const target = path.join(targetLexical, `local-source${extension}`);
    try { await copyFile(path.resolve(input.source), target, constants.COPYFILE_EXCL); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw failure("LOCAL_TARGET_EXISTS", "Local job target already exists"); throw error; }
    if (await hash(target) !== descriptor.version?.hash) throw failure("LOCAL_COPY_INVALID", "Local source copy failed verification");
    return { descriptor, files: [target] };
  }
}

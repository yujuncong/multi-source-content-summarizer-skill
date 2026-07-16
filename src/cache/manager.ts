import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

import { AppError } from "../domain/errors.js";

export interface CleanupJob { state: string; publishingVerified: boolean; failedAt: string | null; expiresAt: string | null }
export interface RegisteredArtifact { path: string }
export interface CacheRepository {
  getCleanupJob(jobId: string): CleanupJob | undefined;
  listArtifacts(jobId: string): readonly RegisteredArtifact[];
  setFailedCacheExpiry(jobId: string, expiresAt: string): void;
}
export type CacheRacePhase = "beforeQuarantine" | "afterQuarantineCreated" | "afterArtifactValidation" | "afterQuarantine";
export interface CacheManagerOptions { cacheRoot: string; repository: CacheRepository; now?: () => Date; raceHook?: (phase: CacheRacePhase, path: string) => void | Promise<void> }
export interface CleanupResult { deleted: string[]; deferredUntil: string | null }
interface Identity { dev: number; ino: number }

function isNestedOrEqual(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
function isStrictlyNested(child: string, root: string): boolean { return child !== root && isNestedOrEqual(child, root); }
function identity(stats: { dev: number; ino: number }): Identity { return { dev: stats.dev, ino: stats.ino }; }
function sameIdentity(left: Identity, right: Identity): boolean { return left.dev === right.dev && left.ino === right.ino; }
function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function validJobId(value: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.endsWith(".") || value.endsWith(" ")) return false;
  const device = value.split(".", 1)[0]!.toUpperCase();
  return !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(device);
}
function parseIso(value: string | null, label: string): Date {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw new AppError({ code: "CACHE_STATE_INVALID", retryable: false, publicMessage: `${label} must be a valid UTC ISO timestamp` });
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) throw new AppError({ code: "CACHE_STATE_INVALID", retryable: false, publicMessage: `${label} must be a valid UTC ISO timestamp` });
  return date;
}

export class CacheManager {
  constructor(private readonly options: CacheManagerOptions) {}

  async cleanupJob(jobId: string, retainedPaths: readonly string[]): Promise<CleanupResult> {
    if (!validJobId(jobId)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Cleanup job identifier is unsafe" });
    const lexicalRoot = path.resolve(this.options.cacheRoot);
    const cacheRoot = await realpath(lexicalRoot);
    const rootStats = await lstat(lexicalRoot);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) throw new AppError({ code: "CACHE_UNSAFE_ARTIFACT", retryable: false, publicMessage: "Cache root must be a manager-owned real directory" });
    const rootIdentity = identity(rootStats);
    const job = this.options.repository.getCleanupJob(jobId);
    if (!job) throw new AppError({ code: "JOB_NOT_FOUND", retryable: false, publicMessage: "Cleanup job was not found" });
    const now = this.options.now?.() ?? new Date();
    if (job.state === "failed") {
      const failedAt = parseIso(job.failedAt, "failedAt");
      const expiresAt = job.expiresAt ? parseIso(job.expiresAt, "expiresAt").toISOString() : new Date(failedAt.getTime() + 86_400_000).toISOString();
      if (!job.expiresAt) this.options.repository.setFailedCacheExpiry(jobId, expiresAt);
      if (now.getTime() < new Date(expiresAt).getTime()) return { deleted: [], deferredUntil: expiresAt };
    } else if (!job.publishingVerified) {
      throw new AppError({ code: "CACHE_PUBLISHING_UNVERIFIED", retryable: false, publicMessage: "Publishing must be verified before cache cleanup" });
    }

    const lexicalJob = path.join(lexicalRoot, jobId);
    const jobReal = await realpath(lexicalJob);
    if (!isStrictlyNested(jobReal, cacheRoot)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Owned job directory escapes the cache root" });
    const jobStats = await lstat(lexicalJob);
    if (!jobStats.isDirectory() || jobStats.isSymbolicLink()) throw new AppError({ code: "CACHE_UNSAFE_ARTIFACT", retryable: false, publicMessage: "Cleanup requires a manager-owned job directory" });
    const jobIdentity = identity(jobStats);
    await this.options.raceHook?.("beforeQuarantine", lexicalJob);
    await this.assertIdentity(lexicalRoot, rootIdentity, cacheRoot);
    await this.assertIdentity(lexicalJob, jobIdentity, jobReal);
    const quarantine = await mkdtemp(path.join(jobReal, ".cleanup-"));
    const quarantineIdentity = identity(await lstat(quarantine));
    const retained = new Set(retainedPaths.map(pathKey));
    const deleted: string[] = [];
    try {
      await this.options.raceHook?.("afterQuarantineCreated", quarantine);
      await this.assertIdentity(lexicalRoot, rootIdentity, cacheRoot);
      await this.assertIdentity(lexicalJob, jobIdentity, jobReal);
      if (!isStrictlyNested(await realpath(quarantine), jobReal)) throw new AppError({ code: "CACHE_PATH_RACE", retryable: false, publicMessage: "Cache quarantine escaped the owned job directory" });
      await this.assertIdentity(quarantine, quarantineIdentity, quarantine);
      for (const artifact of this.options.repository.listArtifacts(jobId)) {
        const artifactPath = path.resolve(artifact.path);
        if (!isNestedOrEqual(artifactPath, lexicalJob)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Registered artifact is outside the owned job directory" });
        if (pathKey(artifactPath) === pathKey(lexicalJob)) continue;
        if (retained.has(pathKey(artifactPath))) continue;
        let stats;
        try { stats = await lstat(artifactPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        if (!stats.isFile() || stats.isSymbolicLink()) throw new AppError({ code: "CACHE_UNSAFE_ARTIFACT", retryable: false, publicMessage: "Cleanup only accepts regular registered files" });
        const fileIdentity = identity(stats);
        const artifactReal = await realpath(artifactPath);
        if (!isNestedOrEqual(artifactReal, jobReal)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Registered artifact resolves outside the owned job directory" });
        await this.options.raceHook?.("afterArtifactValidation", artifactPath);
        await this.assertIdentity(lexicalRoot, rootIdentity, cacheRoot);
        await this.assertIdentity(lexicalJob, jobIdentity, jobReal);
        await this.assertIdentity(artifactPath, fileIdentity, artifactReal);
        const quarantined = path.join(quarantine, randomUUID());
        await rename(artifactPath, quarantined);
        await this.options.raceHook?.("afterQuarantine", quarantined);
        await this.assertIdentity(quarantine, quarantineIdentity, quarantine);
        await this.assertIdentity(quarantined, fileIdentity, quarantined);
        await unlink(quarantined);
        deleted.push(artifact.path);
      }
    } finally {
      await this.removeEmptyOwnedDirectory(quarantine, quarantineIdentity);
    }
    await this.assertIdentity(lexicalRoot, rootIdentity, cacheRoot);
    await this.assertIdentity(lexicalJob, jobIdentity, jobReal);
    await this.removeEmptyDescendants(jobReal);
    return { deleted, deferredUntil: null };
  }

  private async removeEmptyDescendants(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const child = path.join(directory, entry.name); const stats = await lstat(child); const resolved = await realpath(child);
      if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== child || !isStrictlyNested(resolved, directory)) continue;
      const childIdentity = identity(stats); await this.removeEmptyDescendants(child); await this.removeEmptyOwnedDirectory(child, childIdentity);
    }
  }

  private async assertIdentity(lexicalPath: string, expected: Identity, expectedReal: string): Promise<void> {
    try {
      const actualReal = await realpath(lexicalPath); const stats = await lstat(lexicalPath); const actual = identity(stats);
      if (stats.isSymbolicLink() || actualReal !== expectedReal || !sameIdentity(actual, expected)) throw new Error("identity changed");
    } catch (cause) {
      throw new AppError({ code: "CACHE_PATH_RACE", retryable: false, publicMessage: "Cache path identity changed during cleanup", cause });
    }
  }
  private async removeEmptyOwnedDirectory(directory: string, expected: Identity): Promise<void> {
    try {
      const stats = await lstat(directory); const resolved = await realpath(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== directory || !sameIdentity(identity(stats), expected)) return;
      await rmdir(directory);
    } catch { /* retain non-empty, missing, or unverifiable quarantine paths */ }
  }
}

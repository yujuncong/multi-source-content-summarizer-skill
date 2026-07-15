import { lstat, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import { AppError } from "../domain/errors.js";

export interface CleanupJob { state: string; publishingVerified: boolean; failedAt: string | null; expiresAt: string | null }
export interface RegisteredArtifact { path: string }
export interface CacheRepository {
  getCleanupJob(jobId: string): CleanupJob | undefined;
  listArtifacts(jobId: string): readonly RegisteredArtifact[];
  setFailedCacheExpiry(jobId: string, expiresAt: string): void;
}
export interface CacheManagerOptions { cacheRoot: string; repository: CacheRepository; now?: () => Date }
export interface CleanupResult { deleted: string[]; deferredUntil: string | null }

function isNestedOrEqual(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export class CacheManager {
  constructor(private readonly options: CacheManagerOptions) {}

  async cleanupJob(jobId: string, retainedPaths: readonly string[]): Promise<CleanupResult> {
    const cacheRoot = await realpath(this.options.cacheRoot);
    const job = this.options.repository.getCleanupJob(jobId);
    if (!job) throw new AppError({ code: "JOB_NOT_FOUND", retryable: false, publicMessage: "Cleanup job was not found" });
    const now = (this.options.now ?? (() => new Date()))();
    if (job.state === "failed") {
      if (!job.failedAt) throw new AppError({ code: "CACHE_STATE_INVALID", retryable: false, publicMessage: "Failed job has no failure timestamp" });
      const expiresAt = job.expiresAt ?? new Date(new Date(job.failedAt).getTime() + 24 * 60 * 60 * 1000).toISOString();
      if (!job.expiresAt) this.options.repository.setFailedCacheExpiry(jobId, expiresAt);
      if (now.getTime() < new Date(expiresAt).getTime()) return { deleted: [], deferredUntil: expiresAt };
    } else if (!job.publishingVerified) {
      throw new AppError({ code: "CACHE_PUBLISHING_UNVERIFIED", retryable: false, publicMessage: "Publishing must be verified before cache cleanup" });
    }
    const retained = new Set(retainedPaths.map((value) => path.resolve(value)));
    const deleted: string[] = [];
    for (const artifact of this.options.repository.listArtifacts(jobId)) {
      const artifactPath = path.resolve(artifact.path);
      if (!isNestedOrEqual(artifactPath, cacheRoot)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Registered artifact is outside the cache root" });
      if (retained.has(artifactPath)) continue;
      const parentReal = await realpath(path.dirname(artifactPath));
      if (!isNestedOrEqual(parentReal, cacheRoot)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Registered artifact parent escapes the cache root" });
      let stats;
      try { stats = await lstat(artifactPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!stats.isSymbolicLink()) {
        const artifactReal = await realpath(artifactPath);
        if (!isNestedOrEqual(artifactReal, cacheRoot)) throw new AppError({ code: "CACHE_PATH_ESCAPE", retryable: false, publicMessage: "Registered artifact resolves outside the cache root" });
        if (!stats.isFile()) throw new AppError({ code: "CACHE_UNSAFE_ARTIFACT", retryable: false, publicMessage: "Cleanup only deletes registered files or symbolic links" });
      }
      await unlink(artifactPath);
      deleted.push(artifact.path);
    }
    return { deleted, deferredUntil: null };
  }
}

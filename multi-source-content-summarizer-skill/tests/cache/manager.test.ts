import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CacheManager, type CacheRepository } from "../../src/cache/manager.js";

const temporaryDirectories: string[] = [];
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "mscs-cache-")); temporaryDirectories.push(parent);
  const root = path.join(parent, "cache"); const job = path.join(root, "job-1"); mkdirSync(job, { recursive: true });
  const artifact = path.join(job, "audio.wav"); writeFileSync(artifact, "audio");
  return { parent, root, job, artifact };
}

function repository(overrides: Partial<CacheRepository> = {}): CacheRepository {
  return {
    getCleanupJob: () => ({ state: "completed", publishingVerified: true, failedAt: null, expiresAt: null }),
    listArtifacts: () => [],
    setFailedCacheExpiry: vi.fn(),
    ...overrides,
  };
}

describe("CacheManager", () => {
  it.each([".", "..", "job/child", "job\\child", "C:drive", "CON", "nul.txt", "LPT1"])('rejects unsafe job identifier "%s"', async (jobId) => {
    const { root } = fixture();
    const manager = new CacheManager({ cacheRoot: root, repository: repository() });
    await expect(manager.cleanupJob(jobId, [])).rejects.toMatchObject({ code: "CACHE_PATH_ESCAPE" });
  });

  it("deletes only exact registered files after publishing is verified", async () => {
    const { root, artifact, job } = fixture();
    const unregistered = path.join(job, "keep.txt"); writeFileSync(unregistered, "keep");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }) });
    expect(await manager.cleanupJob("job-1", [])).toEqual({ deleted: [artifact], deferredUntil: null });
    expect(() => readFileSync(artifact)).toThrow();
    expect(readFileSync(unregistered, "utf8")).toBe("keep");
  });

  it("does not delete retained Obsidian paths or unverified publishing artifacts", async () => {
    const first = fixture();
    const retainedManager = new CacheManager({ cacheRoot: first.root, repository: repository({ listArtifacts: () => [{ path: first.artifact }] }) });
    expect((await retainedManager.cleanupJob("job-1", [first.artifact])).deleted).toEqual([]);
    expect(readFileSync(first.artifact, "utf8")).toBe("audio");

    const unverifiedManager = new CacheManager({ cacheRoot: first.root, repository: repository({ getCleanupJob: () => ({ state: "completed", publishingVerified: false, failedAt: null, expiresAt: null }), listArtifacts: () => [{ path: first.artifact }] }) });
    await expect(unverifiedManager.cleanupJob("job-1", [])).rejects.toThrow(/verified/i);
    expect(readFileSync(first.artifact, "utf8")).toBe("audio");
  });

  it("matches retained paths using Windows case-insensitive path semantics", async () => {
    if (process.platform !== "win32") return;
    const fixtureValue = fixture();
    const manager = new CacheManager({ cacheRoot: fixtureValue.root, repository: repository({ listArtifacts: () => [{ path: fixtureValue.artifact }] }) });
    expect((await manager.cleanupJob("job-1", [fixtureValue.artifact.toUpperCase()])).deleted).toEqual([]);
    expect(readFileSync(fixtureValue.artifact, "utf8")).toBe("audio");
  });

  it("rejects an initially linked job directory as not manager-owned", async () => {
    const { root, job, artifact } = fixture();
    const owned = `${job}-owned`;
    renameSync(job, owned);
    symlinkSync(owned, job, "junction");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }) });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_UNSAFE_ARTIFACT" });
    expect(readFileSync(path.join(owned, "audio.wav"), "utf8")).toBe("audio");
  });

  it("rejects registered traversal and real paths outside the cache root", async () => {
    const { parent, root } = fixture();
    const outside = path.join(parent, "outside.txt"); writeFileSync(outside, "outside");
    const traversal = path.join(root, "..", "outside.txt");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: traversal }] }) });
    await expect(manager.cleanupJob("job-1", [])).rejects.toThrow(/outside|cache root/i);
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });

  it("rejects a registered symlink without following, moving, or deleting its target", async () => {
    const { parent, root, job } = fixture();
    const outsideDir = path.join(parent, "outside-dir"); mkdirSync(outsideDir); const target = path.join(outsideDir, "valuable.txt"); writeFileSync(target, "valuable");
    const link = path.join(job, "linked"); symlinkSync(outsideDir, link, "junction");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: link }] }) });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_UNSAFE_ARTIFACT" });
    expect(readFileSync(target, "utf8")).toBe("valuable");
  });

  it("sets failed cache expiry to failed_at + 24h and defers cleanup", async () => {
    const { root, artifact } = fixture(); const setFailedCacheExpiry = vi.fn();
    const failedAt = "2026-07-15T00:00:00.000Z";
    const manager = new CacheManager({ cacheRoot: root, now: () => new Date("2026-07-15T01:00:00.000Z"), repository: repository({ getCleanupJob: () => ({ state: "failed", publishingVerified: false, failedAt, expiresAt: null }), listArtifacts: () => [{ path: artifact }], setFailedCacheExpiry }) });
    expect(await manager.cleanupJob("job-1", [])).toEqual({ deleted: [], deferredUntil: "2026-07-16T00:00:00.000Z" });
    expect(setFailedCacheExpiry).toHaveBeenCalledWith("job-1", "2026-07-16T00:00:00.000Z");
    expect(readFileSync(artifact, "utf8")).toBe("audio");
  });

  it.each(["not-a-date", "2026-07-15", "2026-02-30T00:00:00.000Z"])("rejects invalid failedAt %s without deletion", async (failedAt) => {
    const { root, artifact } = fixture();
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ getCleanupJob: () => ({ state: "failed", publishingVerified: false, failedAt, expiresAt: null }), listArtifacts: () => [{ path: artifact }] }) });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_STATE_INVALID" });
    expect(readFileSync(artifact, "utf8")).toBe("audio");
  });

  it("fails closed when the owned job directory is replaced after validation", async () => {
    const { parent, root, job, artifact } = fixture();
    const original = `${job}-original`; const outside = path.join(parent, "outside-job"); mkdirSync(outside); const outsideFile = path.join(outside, "audio.wav"); writeFileSync(outsideFile, "outside");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }), raceHook: async (phase) => {
      if (phase === "afterArtifactValidation") { renameSync(job, original); symlinkSync(outside, job, "junction"); }
    } });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_PATH_RACE" });
    expect(readFileSync(outsideFile, "utf8")).toBe("outside");
  });

  it("rechecks root and job identities immediately before creating quarantine", async () => {
    const { parent, root, job, artifact } = fixture(); const original = `${job}-original`; const outside = path.join(parent, "outside-job"); mkdirSync(outside); writeFileSync(path.join(outside, "audio.wav"), "outside");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }), raceHook: async (phase) => {
      if ((phase as string) === "beforeQuarantine") { renameSync(job, original); symlinkSync(outside, job, "junction"); }
    } });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_PATH_RACE" });
    expect(readFileSync(path.join(outside, "audio.wav"), "utf8")).toBe("outside");
  });

  it("rechecks root and job immediately after quarantine creation", async () => {
    const { parent, root, job, artifact } = fixture(); const original = `${job}-original`; const outside = path.join(parent, "outside-job"); mkdirSync(outside); writeFileSync(path.join(outside, "audio.wav"), "outside");
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }), raceHook: async (phase) => {
      if ((phase as string) === "afterQuarantineCreated") { renameSync(job, original); symlinkSync(outside, job, "junction"); }
    } });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_PATH_RACE" });
    expect(readFileSync(path.join(outside, "audio.wav"), "utf8")).toBe("outside");
  });

  it("never removes a quarantine path whose identity is replaced", async () => {
    const { parent, root, artifact } = fixture(); const outside = path.join(parent, "outside-quarantine"); mkdirSync(outside); writeFileSync(path.join(outside, "valuable.txt"), "valuable");
    let moved = "";
    const manager = new CacheManager({ cacheRoot: root, repository: repository({ listArtifacts: () => [{ path: artifact }] }), raceHook: async (phase, quarantine) => {
      if ((phase as string) === "afterQuarantineCreated") { moved = `${quarantine}-owned`; renameSync(quarantine, moved); symlinkSync(outside, quarantine, "junction"); }
    } });
    await expect(manager.cleanupJob("job-1", [])).rejects.toMatchObject({ code: "CACHE_PATH_RACE" });
    expect(readFileSync(path.join(outside, "valuable.txt"), "utf8")).toBe("valuable");
    expect(moved).not.toBe("");
  });
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/db/database.js";
import { CacheManager } from "../../src/cache/manager.js";
import type {
  AcquiredSource,
  FrameEvidence,
  PublishReceipt,
  SourceDescriptor,
  SummaryResult,
  TranscriptSegment,
} from "../../src/domain/contracts.js";
import { AppError } from "../../src/domain/errors.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { JobWorker, streamFileIntegrity, type WorkerPipeline } from "../../src/jobs/worker.js";

const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function fixture(overrides: Partial<WorkerPipeline> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-worker-"));
  const cacheRoot = path.join(root, "cache");
  mkdirSync(cacheRoot);
  const database = openDatabase(path.join(root, "jobs.sqlite"));
  databases.push(database);
  const repository = new JobRepository(database);
  const source: SourceDescriptor = {
    kind: "web",
    contentId: "article-1",
    title: "Article",
    canonicalUrl: "https://example.com/article-1",
    canProcess: true,
    media: "video",
  };
  const calls: string[] = [];
  const transcript: TranscriptSegment[] = [{ startMs: 0, endMs: 1_000, text: "hello" }];
  const frames: FrameEvidence[] = [{ timestampMs: 0, path: "frame.jpg", score: 1, ocrText: "", reason: ["scene"] }];
  const summary: SummaryResult = {
    abstract: "summary",
    abstractEvidence: [{ timestampMs: 0 }],
    sections: [],
    cards: [],
  };
  const receipt: PublishReceipt = { sourceNote: "note.md", cards: [], retainedAttachments: [], verified: true };
  const pipeline: WorkerPipeline = {
    acquire: async ({ source: value, targetDir, signal }) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      calls.push("acquire");
      const media = path.join(targetDir, "video.mp4"); writeFileSync(media, "video"); return { descriptor: value, files: [media] };
    },
    transcribe: async ({ signal }) => { expect(signal).toBeInstanceOf(AbortSignal); calls.push("transcribe"); return { transcript, files: [] }; },
    analyze: async ({ signal, targetDir }) => { expect(signal).toBeInstanceOf(AbortSignal); calls.push("analyze"); const frame = path.join(targetDir, "frame.jpg"); writeFileSync(frame, "frame"); return { frames: [{ ...frames[0]!, path: frame }], files: [frame] }; },
    summarize: async ({ signal }) => { expect(signal).toBeInstanceOf(AbortSignal); calls.push("summarize"); return summary; },
    publish: async ({ signal, jobId, versionHash }) => { expect(signal).toBeInstanceOf(AbortSignal); expect(jobId).toMatch(/^[0-9a-f-]{36}$/); expect(versionHash).toMatch(/^sha256:[0-9a-f]{64}$/); calls.push("publish"); return receipt; },
    cleanup: async ({ publishingVerified }) => { expect(publishingVerified).toBe(true); calls.push("cleanup"); },
    ...overrides,
  };
  const worker = new JobWorker({ repository, cacheRoot, pipeline, workerId: "worker-a", retry: { maxAttempts: 2, baseDelayMs: 1 } });
  const job = repository.create({ sourceKey: "web:article-1", source });
  return { root, cacheRoot, database, repository, source, calls, transcript, frames, summary, receipt, pipeline, worker, job };
}

describe("JobWorker", () => {
  it("persists the exact stage sequence, checkpoint artifacts, verified publish, then cleanup", async () => {
    const value = fixture();

    await expect(value.worker.runOnce(new AbortController().signal)).resolves.toMatchObject({ state: "completed" });

    expect(value.calls).toEqual(["acquire", "transcribe", "analyze", "summarize", "publish", "cleanup"]);
    expect(value.repository.listEvents(value.job.id).map(({ from, to }) => `${from}->${to}`)).toEqual([
      "queued->acquiring", "acquiring->transcribing", "transcribing->analyzing",
      "analyzing->summarizing", "summarizing->publishing", "publishing->completed",
    ]);
    expect(value.repository.listArtifacts(value.job.id).map((artifact) => artifact.kind)).toEqual(["cache_dir", "acquired_file_0", "acquired", "transcript", "frames_file_0", "frames", "summary", "publish_receipt"]);
    for (const artifact of value.repository.listArtifacts(value.job.id).filter((item) => item.kind !== "cache_dir")) expect(artifact.path).not.toBe(path.join(value.cacheRoot, value.job.id));
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", publishingVerified: true });
    const cacheArtifact = value.repository.getArtifact(value.job.id, "cache_dir")!;
    expect(realpathSync(cacheArtifact.path)).toBe(realpathSync(path.join(value.cacheRoot, value.job.id)));
  });

  it("restarts after a persisted transcript without downloading or transcribing again", async () => {
    const value = fixture(); let crashed = false;
    const crashing = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "crashing", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook: (phase, stage) => { if (!crashed && phase === "afterStageCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_CRASH", retryable: true, publicMessage: "simulated crash" }); } } });
    await expect(crashing.runOnce(new AbortController().signal)).rejects.toBeDefined(); value.calls.length = 0; value.repository.retry(value.job.id); await value.worker.runOnce(new AbortController().signal);

    expect(value.calls).toEqual(["analyze", "summarize", "publish", "cleanup"]);
    expect(value.repository.get(value.job.id)?.state).toBe("completed");
  });

  it("detects a tampered checkpoint marker and safely redoes that stage without reacquiring", async () => {
    const value = fixture(); let crashed = false;
    const crashing = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "tamper-crash", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook: (phase, stage) => { if (!crashed && phase === "afterStageCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_CRASH", retryable: true, publicMessage: "simulated crash" }); } } });
    await expect(crashing.runOnce(new AbortController().signal)).rejects.toBeDefined(); writeFileSync(value.repository.getArtifact(value.job.id, "transcript")!.path, "tampered"); value.calls.length = 0; value.repository.retry(value.job.id);
    await value.worker.runOnce(new AbortController().signal); expect(value.calls).toEqual(["transcribe", "analyze", "summarize", "publish", "cleanup"]);
  });

  it("recovers a crash after marker rename without committing a false checkpoint", async () => {
    const value = fixture(); let crashed = false;
    const crashing = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "rename-crash", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook: (phase, stage) => { if (!crashed && phase === "afterMarkerRename" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_CRASH", retryable: true, publicMessage: "simulated crash" }); } } });
    await expect(crashing.runOnce(new AbortController().signal)).rejects.toBeDefined(); expect(value.repository.getArtifact(value.job.id, "transcript")).toBeUndefined(); value.repository.retry(value.job.id);
    const manager = new CacheManager({ cacheRoot: value.cacheRoot, repository: value.repository }); value.pipeline.cleanup = async ({ jobId, retainedPaths }) => { await manager.cleanupJob(jobId, retainedPaths); }; await value.worker.runOnce(new AbortController().signal);
    expect(value.calls.filter((call) => call === "acquire")).toHaveLength(1); expect(value.calls.filter((call) => call === "transcribe")).toHaveLength(2); expect(value.repository.listArtifacts(value.job.id).filter((item) => item.kind.startsWith("checkpoint_temp_")).every((item) => !existsSync(item.path))).toBe(true);
    expect(readdirSync(path.join(value.cacheRoot, value.job.id))).toEqual([]);
  });

  it("cancels through AbortSignal and never publishes or cleans up", async () => {
    const controller = new AbortController();
    const value = fixture({
      transcribe: async ({ signal }) => {
        controller.abort();
        signal.throwIfAborted();
        return { transcript: [], files: [] };
      },
    });

    await expect(value.worker.runOnce(controller.signal)).rejects.toMatchObject({ code: "JOB_CANCELLED" });

    expect(value.repository.get(value.job.id)?.state).toBe("cancelled");
    expect(value.calls).not.toContain("publish");
    expect(value.calls).not.toContain("cleanup");
  });

  it("schedules bounded retryable failures but never retries retryable:false", async () => {
    let retryableCalls = 0;
    const retryable = fixture({ acquire: async () => { retryableCalls += 1; throw new AppError({ code: "TEMP", retryable: true, publicMessage: "Temporary failure" }); } });
    await expect(retryable.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "TEMP" });
    expect(retryable.repository.get(retryable.job.id)).toMatchObject({ state: "failed", attempts: 1 });
    expect(retryable.repository.get(retryable.job.id)?.nextAttemptAt).toMatch(/Z$/);
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(retryable.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "TEMP" });
    expect(retryableCalls).toBe(2);
    expect(retryable.repository.get(retryable.job.id)).toMatchObject({ attempts: 2, nextAttemptAt: null });
    expect(() => retryable.repository.retry(retryable.job.id)).toThrow(/cannot be retried/i);

    let terminalCalls = 0;
    const terminal = fixture({ acquire: async () => { terminalCalls += 1; throw new AppError({ code: "BAD", retryable: false, publicMessage: "Permanent failure" }); } });
    await expect(terminal.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "BAD" });
    const failed = terminal.repository.get(terminal.job.id)!;
    expect(failed).toMatchObject({ state: "failed", attempts: 1, nextAttemptAt: null });
    expect(new Date(failed.expiresAt!).getTime() - new Date(failed.failedAt!).getTime()).toBe(86_400_000);
    await expect(terminal.worker.runOnce(new AbortController().signal)).resolves.toBeUndefined();
    expect(terminalCalls).toBe(1);
  });

  it("rejects invalid adapter output before checkpointing and prevents two workers running one job", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const value = fixture({ acquire: async ({ source }) => { await gate; return { descriptor: source, files: [] } as AcquiredSource; } });
    const second = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "worker-b" });
    const firstRun = value.worker.runOnce(new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await expect(second.runOnce(new AbortController().signal)).resolves.toBeUndefined();
    release();
    await expect(firstRun).rejects.toMatchObject({ code: "ADAPTER_OUTPUT_INVALID" });
    expect(value.repository.getArtifact(value.job.id, "acquired")).toBeUndefined();
  });

  it("rejects content whose acquired version no longer matches the inspected job identity", async () => {
    const value = fixture({ acquire: async ({ source, targetDir }) => { const media = path.join(targetDir, "changed.mp4"); writeFileSync(media, "changed"); return { descriptor: { ...source, version: { hash: "changed" } }, files: [media] }; } });
    await expect(value.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "SOURCE_VERSION_CHANGED" }); expect(value.repository.getArtifact(value.job.id, "acquired")).toBeUndefined();
  });

  it("renews ownership during a stage that lasts longer than the lease", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const value = fixture({ acquire: async ({ source, targetDir }) => { await gate; const media = path.join(targetDir, "slow.mp4"); writeFileSync(media, "video"); return { descriptor: source, files: [media] }; } });
    const first = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-a", leaseMs: 90 });
    const second = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-b", leaseMs: 90 });
    const running = first.runOnce(new AbortController().signal); await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(second.runOnce(new AbortController().signal)).resolves.toBeUndefined(); release(); await expect(running).resolves.toMatchObject({ state: "completed" });
  });

  it("rejects a stale claimant even when the replacement uses the same workerId", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const value = fixture({ acquire: async ({ source, targetDir }) => { await gate; const media = path.join(targetDir, "stale.mp4"); writeFileSync(media, "video"); return { descriptor: source, files: [media] }; } });
    const staleWorker = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "shared-name", leaseMs: 60_000 });
    const staleRun = staleWorker.runOnce(new AbortController().signal); await new Promise((resolve) => setTimeout(resolve, 5));
    const replacement = value.repository.claimNext({ workerId: "shared-name", leaseMs: 60_000, now: new Date(Date.now() + 120_000) });
    expect(replacement?.claimToken).toBeTruthy(); release();
    await expect(staleRun).rejects.toMatchObject({ code: "JOB_LEASE_LOST" });
    expect(() => value.repository.putArtifact(value.job.id, "bypass", path.join(value.cacheRoot, value.job.id), {})).toThrow(/ownership|lease/i);
    expect(() => value.repository.transition(value.job.id, "transcribing")).toThrow(/ownership|lease/i);
    expect(value.repository.getArtifact(value.job.id, "acquired")).toBeUndefined(); expect(value.repository.get(value.job.id)?.state).toBe("acquiring");
  });

  it("deletes every registered temporary stage file while retaining published Obsidian attachments", async () => {
    const value = fixture(); const retained = path.join(value.root, "obsidian-retained.jpg"); writeFileSync(retained, "published");
    value.pipeline.transcribe = async ({ targetDir }) => { const audio = path.join(targetDir, "audio.wav"); const chunk = path.join(targetDir, "chunk-1.wav"); writeFileSync(audio, "audio"); writeFileSync(chunk, "chunk"); return { transcript: value.transcript, files: [audio, chunk] }; };
    value.pipeline.publish = async () => ({ ...value.receipt, retainedAttachments: [retained] });
    const manager = new CacheManager({ cacheRoot: value.cacheRoot, repository: value.repository });
    value.pipeline.cleanup = async ({ jobId, retainedPaths, publishingVerified }) => { expect(publishingVerified).toBe(true); await manager.cleanupJob(jobId, retainedPaths); };
    await value.worker.runOnce(new AbortController().signal);
    expect(existsSync(retained)).toBe(true); expect(readdirSync(path.join(value.cacheRoot, value.job.id))).toEqual([]);
    expect(value.repository.listArtifacts(value.job.id).map((item) => item.kind)).toEqual(expect.arrayContaining(["acquired_file_0", "transcript_file_0", "transcript_file_1", "frames_file_0"]));
    expect(value.repository.listArtifacts(value.job.id).filter((item) => item.kind !== "cache_dir").every((item) => !existsSync(item.path))).toBe(true);
  });

  it("keeps a published job completed while retrying cleanup without reprocessing or republishing", async () => {
    const value = fixture(); let cleanups = 0; value.pipeline.cleanup = async () => { cleanups += 1; if (cleanups === 1) throw new AppError({ code: "CLEANUP_INTERRUPTED", retryable: true, publicMessage: "cleanup interrupted" }); };
    await expect(value.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "CLEANUP_PENDING" });
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "pending" }); const before = [...value.calls];
    await value.worker.runOnce(new AbortController().signal); expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
    expect(value.calls.filter((call) => call === "publish")).toHaveLength(1); expect(value.calls.filter((call) => call === "acquire")).toHaveLength(1); expect(value.calls.slice(before.length)).toEqual([]); expect(cleanups).toBe(2);
  });

  it("retries cleanup after files were already deleted without repeating publish", async () => {
    const value = fixture(); const manager = new CacheManager({ cacheRoot: value.cacheRoot, repository: value.repository }); let crashed = false;
    value.pipeline.cleanup = async ({ jobId, retainedPaths }) => { await manager.cleanupJob(jobId, retainedPaths); if (!crashed) { crashed = true; throw new AppError({ code: "SIMULATED_CLEANUP_CRASH", retryable: true, publicMessage: "simulated cleanup crash" }); } };
    await expect(value.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "CLEANUP_PENDING" }); expect(readdirSync(path.join(value.cacheRoot, value.job.id))).toEqual([]);
    await value.worker.runOnce(new AbortController().signal); expect(value.calls.filter((call) => call === "publish")).toHaveLength(1); expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
  });

  it("resumes an idempotent cleanup after only some registered files were deleted", async () => {
    const value = fixture(); const manager = new CacheManager({ cacheRoot: value.cacheRoot, repository: value.repository }); let attempts = 0;
    value.pipeline.cleanup = async ({ jobId, retainedPaths }) => {
      attempts += 1;
      if (attempts === 1) {
        const firstFile = value.repository.listArtifacts(jobId).find((item) => item.kind !== "cache_dir" && existsSync(item.path));
        expect(firstFile).toBeDefined(); unlinkSync(firstFile!.path);
        throw new AppError({ code: "SIMULATED_MID_CLEANUP_CRASH", retryable: true, publicMessage: "simulated mid-cleanup crash" });
      }
      await manager.cleanupJob(jobId, retainedPaths);
    };
    await expect(value.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "CLEANUP_PENDING" });
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "pending" });
    await value.worker.runOnce(new AbortController().signal);
    expect(readdirSync(path.join(value.cacheRoot, value.job.id))).toEqual([]); expect(value.calls.filter((call) => call === "publish")).toHaveLength(1); expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
  });

  it("streams integrity for a large sparse artifact and supports cancellation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-stream-hash-")); const large = path.join(root, "large.bin"); writeFileSync(large, ""); truncateSync(large, 64 * 1024 * 1024);
    await expect(streamFileIntegrity(large, root, new AbortController().signal)).resolves.toMatchObject({ size: 64 * 1024 * 1024, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const cancelled = new AbortController(); cancelled.abort(); await expect(streamFileIntegrity(large, root, cancelled.signal)).rejects.toMatchObject({ code: "JOB_CANCELLED" });
  });
});

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/db/database.js";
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
import { JobWorker, type WorkerPipeline } from "../../src/jobs/worker.js";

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
    transcribe: async ({ signal }) => { expect(signal).toBeInstanceOf(AbortSignal); calls.push("transcribe"); return transcript; },
    analyze: async ({ signal }) => { expect(signal).toBeInstanceOf(AbortSignal); calls.push("analyze"); return frames; },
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
    expect(value.repository.listArtifacts(value.job.id).map((artifact) => artifact.kind)).toEqual(["cache_dir", "source_file_0", "acquired", "transcript", "frames", "summary", "publish_receipt"]);
    for (const artifact of value.repository.listArtifacts(value.job.id).filter((item) => item.kind !== "cache_dir")) expect(artifact.path).not.toBe(path.join(value.cacheRoot, value.job.id));
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", publishingVerified: true });
    const cacheArtifact = value.repository.getArtifact(value.job.id, "cache_dir")!;
    expect(realpathSync(cacheArtifact.path)).toBe(realpathSync(path.join(value.cacheRoot, value.job.id)));
  });

  it("restarts after a persisted transcript without downloading or transcribing again", async () => {
    const value = fixture();
    value.repository.claimNext({ workerId: "dead-worker", leaseMs: 1, now: new Date(0) });
    value.repository.putArtifact(value.job.id, "cache_dir", path.join(value.cacheRoot, value.job.id), {});
    mkdirSync(path.join(value.cacheRoot, value.job.id));
    const video = path.join(value.cacheRoot, value.job.id, "video.mp4"); writeFileSync(video, "video");
    value.repository.putArtifact(value.job.id, "acquired", path.join(value.cacheRoot, value.job.id, ".checkpoint-acquired.json"), { descriptor: value.source, files: [video] });
    value.repository.transition(value.job.id, "transcribing");
    value.repository.putArtifact(value.job.id, "transcript", path.join(value.cacheRoot, value.job.id), { transcript: value.transcript });

    await value.worker.runOnce(new AbortController().signal);

    expect(value.calls).toEqual(["analyze", "summarize", "publish", "cleanup"]);
    expect(value.repository.get(value.job.id)?.state).toBe("completed");
  });

  it("cancels through AbortSignal and never publishes or cleans up", async () => {
    const controller = new AbortController();
    const value = fixture({
      transcribe: async ({ signal }) => {
        controller.abort();
        signal.throwIfAborted();
        return [];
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

  it("renews ownership during a stage that lasts longer than the lease", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const value = fixture({ acquire: async ({ source, targetDir }) => { await gate; const media = path.join(targetDir, "slow.mp4"); writeFileSync(media, "video"); return { descriptor: source, files: [media] }; } });
    const first = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-a", leaseMs: 15 });
    const second = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-b", leaseMs: 15 });
    const running = first.runOnce(new AbortController().signal); await new Promise((resolve) => setTimeout(resolve, 35));
    await expect(second.runOnce(new AbortController().signal)).resolves.toBeUndefined(); release(); await expect(running).resolves.toMatchObject({ state: "completed" });
  });
});

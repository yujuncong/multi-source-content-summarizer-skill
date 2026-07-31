import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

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
import { runWorkerLoop } from "../../src/jobs/worker-loop.js";
import { computePublishVersionHash, JobWorker, streamFileIntegrity, type WorkerPipeline } from "../../src/jobs/worker.js";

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
    acquire: async ({ source: value, request, targetDir, signal }) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(request).toEqual(expect.objectContaining({ screenshots: expect.any(Object) }));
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
  it("includes every trusted evidence locator field in the deterministic publish hash", () => {
    const request = { summaryInstructions: "summarize", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "none" as const, maxCount: 0 } };
    const source: SourceDescriptor = { kind: "web", contentId: "one", title: "One", canProcess: true, media: "text" };
    const reference = { evidenceId: `ev_${"a".repeat(32)}`, pageNumber: 1, blockId: "p1", timestampMs: 100, endTimestampMs: 200, speaker: "SPEAKER_01" };
    const input = { requestVersion: "request-v1", source, request, transcript: [] as TranscriptSegment[], frames: [] as FrameEvidence[], summary: { abstract: "summary", abstractEvidence: [reference], sections: [], cards: [] } satisfies SummaryResult };
    const first = computePublishVersionHash(input);

    expect(computePublishVersionHash(input)).toBe(first);
    for (const changed of [
      { evidenceId: `ev_${"b".repeat(32)}` },
      { pageNumber: 2 },
      { blockId: "p2" },
      { timestampMs: 101 },
      { endTimestampMs: 201 },
      { speaker: "SPEAKER_02" },
    ]) {
      expect(computePublishVersionHash({ ...input, summary: { ...input.summary, abstractEvidence: [{ ...reference, ...changed }] } })).not.toBe(first);
    }
  });

  it("terminally fails a legacy post-acquisition job only when its checkpoint is missing and locator cannot be recovered", async () => {
    const value = fixture(); value.database.prepare("UPDATE jobs SET state = 'transcribing', checkpoint_state = 'transcribing', source_locator = '' WHERE id = ?").run(value.job.id);
    await expect(value.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "LEGACY_SOURCE_LOCATOR_UNRECOVERABLE", retryable: false });
    expect(value.calls).toEqual([]); expect(value.repository.get(value.job.id)).toMatchObject({ state: "failed", nextAttemptAt: null, error: { code: "LEGACY_SOURCE_LOCATOR_UNRECOVERABLE" } });
  });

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

  it("restores word timing, document structure, and evidence IDs after a summary checkpoint", async () => {
    const evidenceId = `ev_${"a".repeat(32)}`;
    const richTranscript: TranscriptSegment[] = [
      {
        startMs: 0,
        endMs: 1_000,
        text: "hello evidence",
        speaker: "SPEAKER_01",
        alignment: "native",
        language: "en",
        confidence: 0.95,
        words: [
          {
            startMs: 100,
            endMs: 500,
            text: "hello",
            speaker: "SPEAKER_01",
            confidence: 0.9,
          },
        ],
      },
    ];
    const richSummary: SummaryResult = {
      abstract: "summary",
      abstractEvidence: [
        {
          evidenceId,
          pageNumber: 1,
          blockId: "pdf-p1-b1",
          sourceQuote: "hello evidence",
        },
      ],
      sections: [
        {
          title: "Evidence",
          body: "Grounded",
          evidence: [
            {
              evidenceId,
              timestampMs: 100,
              endTimestampMs: 500,
              speaker: "SPEAKER_01",
            },
          ],
        },
      ],
      cards: [],
      processingNotes: [
        { code: "OCR_OPTIONAL", message: "OCR was unavailable", severity: "warning" },
      ],
    };
    const summarize = vi.fn(async () => richSummary);
    const publish = vi.fn(async ({ summary }: { summary: SummaryResult }) => {
      expect(summary).toEqual(richSummary);
      return { sourceNote: "note.md", cards: [], retainedAttachments: [], verified: true };
    });
    const value = fixture({
      acquire: async ({ source, targetDir }) => {
        const document = path.join(targetDir, "note.pdf");
        writeFileSync(document, "pdf");
        return {
          descriptor: source,
          files: [document],
          artifacts: [
            {
              kind: "document",
              path: document,
              format: "pdf",
              provenance: "original",
              structure: {
                format: "pdf",
                text: "hello evidence",
                blocks: [
                  {
                    blockId: "pdf-p1-b1",
                    kind: "paragraph",
                    pageNumber: 1,
                    bbox: [0.1, 0.2, 0.8, 0.4],
                    text: "hello evidence",
                  },
                ],
                degraded: [],
              },
            },
          ],
        };
      },
      transcribe: async () => ({ transcript: richTranscript, files: [] }),
      summarize,
      publish: publish as never,
    });
    let crashed = false;
    const firstWorker = new JobWorker({
      repository: value.repository,
      cacheRoot: value.cacheRoot,
      pipeline: value.pipeline,
      workerId: "summary-checkpoint-first",
      retry: { maxAttempts: 2, baseDelayMs: 1 },
      crashHook(phase, stage) {
        if (!crashed && phase === "afterStageCommit" && stage === "summary") {
          crashed = true;
          throw new AppError({
            code: "SIMULATED_CRASH",
            retryable: true,
            publicMessage: "simulated crash",
          });
        }
      },
    });

    await expect(firstWorker.runOnce(new AbortController().signal)).rejects.toMatchObject({
      code: "SIMULATED_CRASH",
    });
    value.repository.retry(value.job.id);
    const secondWorker = new JobWorker({
      repository: value.repository,
      cacheRoot: value.cacheRoot,
      pipeline: value.pipeline,
      workerId: "summary-checkpoint-second",
    });
    const resumed = await secondWorker.runOnce(new AbortController().signal);

    expect(resumed?.state).toBe("completed");
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        summary: expect.objectContaining({
          abstractEvidence: [expect.objectContaining({ evidenceId })],
        }),
      }),
    );
  });

  it("detects a tampered checkpoint marker and safely redoes that stage without reacquiring", async () => {
    const value = fixture(); let crashed = false;
    const crashing = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "tamper-crash", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook: (phase, stage) => { if (!crashed && phase === "afterStageCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_CRASH", retryable: true, publicMessage: "simulated crash" }); } } });
    await expect(crashing.runOnce(new AbortController().signal)).rejects.toBeDefined(); writeFileSync(value.repository.getArtifact(value.job.id, "transcript")!.path, "tampered"); value.calls.length = 0; value.repository.retry(value.job.id);
    await value.worker.runOnce(new AbortController().signal); expect(value.calls).toEqual(["transcribe", "analyze", "summarize", "publish", "cleanup"]);
  });

  it("recovers a crash after marker rename without committing a false checkpoint", async () => {
    const value = fixture(); let crashed = false;
    const crashing = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "rename-crash", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook: (phase, stage) => { if (!crashed && phase === "afterMarkerRenameBeforeCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_CRASH", retryable: true, publicMessage: "simulated crash" }); } } });
    await expect(crashing.runOnce(new AbortController().signal)).rejects.toBeDefined(); expect(value.repository.getArtifact(value.job.id, "transcript")).toBeUndefined();
    const candidates = value.repository.listArtifacts(value.job.id).filter((item) => item.kind.includes("candidate_transcript"));
    expect(candidates).toHaveLength(2); expect(candidates.filter((item) => existsSync(item.path))).toHaveLength(1); value.repository.retry(value.job.id);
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
    let entered!: () => void; const acquireStarted = new Promise<void>((resolve) => { entered = resolve; });
    const value = fixture({ acquire: async ({ source, targetDir }) => { entered(); await gate; const media = path.join(targetDir, "slow.mp4"); writeFileSync(media, "video"); return { descriptor: source, files: [media] }; } });
    const first = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-a", leaseMs: 900 });
    const second = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "short-b", leaseMs: 900 });
    const leaseUntil = () => (value.database.prepare("SELECT lease_until FROM jobs WHERE id = ?").get(value.job.id) as { lease_until: string }).lease_until;
    const running = first.runOnce(new AbortController().signal);
    try {
      await acquireStarted;
      const originalLease = leaseUntil();
      await vi.waitFor(() => expect(leaseUntil()).not.toBe(originalLease), { timeout: 10_000, interval: 10 });
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(originalLease) - Date.now() + 50)));
      await expect(second.runOnce(new AbortController().signal)).resolves.toBeUndefined();
    } finally { release(); }
    await expect(running).resolves.toMatchObject({ state: "completed" });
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

  it("production loop continues after a durable stage failure and succeeds at nextAttemptAt", async () => {
    const value = fixture(); let transcriptions = 0; const errors: string[] = []; const controller = new AbortController(); let sleeps = 0;
    value.pipeline.transcribe = async () => { transcriptions += 1; if (transcriptions === 1) throw new AppError({ code: "TEMP_TRANSCRIBE", retryable: true, publicMessage: `secret ${value.root}` }); return { transcript: value.transcript, files: [] }; };
    await runWorkerLoop({ worker: value.worker, signal: controller.signal, writeError: (message) => errors.push(message), sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 3)); sleeps += 1; if (sleeps >= 2) controller.abort(); } });
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed" }); expect(transcriptions).toBe(2); expect(value.calls.filter((call) => call === "publish")).toHaveLength(1);
    expect(errors.join("\n")).toContain("TEMP_TRANSCRIBE"); expect(errors.join("\n")).not.toContain(value.root); expect(errors.join("\n")).not.toContain("secret");
  });

  it("production loop retries cleanup with durable bounded backoff and never republishes", async () => {
    const value = fixture(); let cleanups = 0; const controller = new AbortController(); let sleeps = 0;
    value.pipeline.cleanup = async () => { cleanups += 1; if (cleanups === 1) throw new AppError({ code: "TEMP_CLEANUP", retryable: true, publicMessage: `secret ${value.root}` }); };
    await runWorkerLoop({ worker: value.worker, signal: controller.signal, writeError: () => undefined, sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 3)); sleeps += 1; if (sleeps >= 2) controller.abort(); } });
    expect(value.repository.get(value.job.id)).toMatchObject({ state: "completed", cleanupStatus: "done", cleanupAttempts: 1, cleanupNextAttemptAt: null }); expect(cleanups).toBe(2); expect(value.calls.filter((call) => call === "publish")).toHaveLength(1);
  });

  it("production loop writes only a sanitized job-error summary to stderr and keeps stdout empty", async () => {
    const controller = new AbortController(); let runs = 0; const secret = "C:\\private\\source-video.mp4";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true); const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runWorkerLoop({ signal: controller.signal, sleep: async () => undefined, worker: { runOnce: async () => { runs += 1; if (runs === 1) throw new AppError({ code: "../../secret", retryable: true, publicMessage: secret }); controller.abort(); return undefined; } } });
      expect(stderr.mock.calls.flat().join(" ")).toContain("code=JOB_ERROR"); expect(stderr.mock.calls.flat().join(" ")).not.toContain(secret); expect(stdout).not.toHaveBeenCalled();
    } finally { stderr.mockRestore(); stdout.mockRestore(); }
  });

  it("streams integrity for a large sparse artifact and supports cancellation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-stream-hash-")); const large = path.join(root, "large.bin"); writeFileSync(large, ""); truncateSync(large, 64 * 1024 * 1024);
    await expect(streamFileIntegrity(large, root, new AbortController().signal)).resolves.toMatchObject({ size: 64 * 1024 * 1024, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const cancelled = new AbortController(); cancelled.abort(); await expect(streamFileIntegrity(large, root, cancelled.signal)).rejects.toMatchObject({ code: "JOB_CANCELLED" });
  });
});

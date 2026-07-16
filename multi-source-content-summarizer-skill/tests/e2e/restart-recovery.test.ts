import { rmSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { AppError } from "../../src/domain/errors.js";
import { JobWorker } from "../../src/jobs/worker.js";
import { e2eFixture, ffmpegAvailable } from "./helpers.js";

const roots: string[] = [];
const databases: Array<{ close(): void }> = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("worker restart recovery E2E", () => {
  it.skipIf(!ffmpegAvailable)("restarts after the durable transcript without reacquiring or retranscribing", async () => {
    const value = e2eFixture(); roots.push(value.root); databases.push(value.database); const signal = new AbortController().signal; const job = await value.service.create("local", value.sourcePath, value.request, signal); let crashed = false;
    const first = new JobWorker({ repository: value.repository, cacheRoot: value.cacheRoot, pipeline: value.pipeline, workerId: "before-restart", retry: { maxAttempts: 2, baseDelayMs: 1 }, crashHook(phase, stage) { if (!crashed && phase === "afterStageCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_PROCESS_EXIT", retryable: true, publicMessage: "simulated process exit" }); } } });

    await expect(first.runOnce(signal)).rejects.toMatchObject({ code: "SIMULATED_PROCESS_EXIT" }); expect(value.repository.get(job.id)).toMatchObject({ state: "failed", checkpoint: "analyzing" }); value.repository.retry(job.id); value.calls.length = 0;
    await value.worker().runOnce(signal);

    expect(value.calls).toEqual(["analyze", "summarize", "publish", "cleanup"]); expect(value.repository.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
  }, 120_000);
});

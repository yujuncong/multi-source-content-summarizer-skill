import { rmSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { AppError } from "../../src/domain/errors.js";
import { e2eFixture, ffmpegAvailable } from "./helpers.js";

const roots: string[] = [];
const databases: Array<{ close(): void }> = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("worker restart recovery E2E", () => {
  it.skipIf(!ffmpegAvailable)("restarts after the durable transcript without reacquiring or retranscribing", async () => {
    let crashed = false; const value = await e2eFixture({ workerId: "before-restart", crashHook(phase, stage) { if (!crashed && phase === "afterStageCommit" && stage === "transcript") { crashed = true; throw new AppError({ code: "SIMULATED_PROCESS_EXIT", retryable: true, publicMessage: "simulated process exit" }); } } }); roots.push(value.root); databases.push(value.runtime); const signal = new AbortController().signal; const job = await value.runtime.service.create("local", value.sourcePath, value.request, signal);

    await expect(value.runtime.worker.runOnce(signal)).rejects.toMatchObject({ code: "SIMULATED_PROCESS_EXIT" }); expect(value.runtime.service.get(job.id)).toMatchObject({ state: "failed", checkpoint: "analyzing" }); value.runtime.service.retry(job.id); value.calls.length = 0;
    await value.runtime.worker.runOnce(signal);

    expect(value.calls[0]).toMatch(/^analyze:[1-9]\d*$/); expect(Number(value.calls[0]!.split(":")[1])).toBeLessThanOrEqual(value.request.screenshots.maxCount); expect(value.calls[1]).toBe(`summarize:${value.request.summaryInstructions}`); expect(value.runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
  }, 120_000);

  it.skipIf(!ffmpegAvailable)("publishes a durable summary checkpoint without calling the summarizer twice", async () => {
    let crashed = false; const value = await e2eFixture({ workerId: "summary-before-restart", crashHook(phase, stage) { if (!crashed && phase === "afterStageCommit" && stage === "summary") { crashed = true; throw new AppError({ code: "SIMULATED_PROCESS_EXIT", retryable: true, publicMessage: "simulated process exit" }); } } }); roots.push(value.root); databases.push(value.runtime); const signal = new AbortController().signal; const job = await value.runtime.service.create("local", value.sourcePath, value.request, signal);

    await expect(value.runtime.worker.runOnce(signal)).rejects.toMatchObject({ code: "SIMULATED_PROCESS_EXIT" });
    expect(value.calls.filter((call) => call.startsWith("summarize:"))).toHaveLength(1);
    value.runtime.service.retry(job.id); value.calls.length = 0;
    await value.runtime.worker.runOnce(signal);

    expect(value.calls.filter((call) => call.startsWith("summarize:"))).toHaveLength(0);
    expect(value.runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
  }, 120_000);
});

import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DailyDigestService } from "../../src/notifications/digest.js";
import { DigestScheduler } from "../../src/notifications/scheduler.js";
import { openDatabase } from "../../src/db/database.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { e2eFixture, ffmpegAvailable } from "./helpers.js";

const roots: string[] = [];
const databases: Array<{ close(): void }> = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("local synthetic video E2E", () => {
  it.skipIf(!ffmpegAvailable)("publishes notes, linked cards and evidence, cleans temporary media, and queues the next-day digest", async () => {
    const value = await e2eFixture(); roots.push(value.root); databases.push(value.runtime); const signal = new AbortController().signal;
    const database = openDatabase(path.join(value.cacheRoot, "jobs.sqlite")); databases.push(database); const repository = new JobRepository(database);
    const job = await value.runtime.service.create("local", value.sourcePath, value.request, signal);
    expect(JSON.stringify(job)).not.toContain(value.sourcePath); expect(repository.get(job.id)?.sourceLocator).toBe(value.sourcePath);

    await value.runtime.worker.runOnce(signal);

    const saved = repository.get(job.id)!; expect(saved).toMatchObject({ state: "completed", publishingVerified: true, cleanupStatus: "done" });
    const metadata = repository.getArtifact(job.id, "publish_receipt")!.metadata as { payload: { receipt: { sourceNote: string; cards: string[]; retainedAttachments: string[] } } }; const receipt = metadata.payload.receipt;
    expect(existsSync(receipt.sourceNote)).toBe(true); expect(receipt.cards).toHaveLength(2); expect(receipt.retainedAttachments.length).toBeGreaterThan(0);
    expect(receipt.retainedAttachments.length).toBeLessThanOrEqual(value.request.screenshots.maxCount); const analyzed = Number(value.calls.find((call) => call.startsWith("analyze:"))?.split(":")[1]); expect(analyzed).toBeGreaterThan(0); expect(analyzed).toBeLessThanOrEqual(value.request.screenshots.maxCount); expect(value.calls).toContain(`summarize:${value.request.summaryInstructions}`);
    const sourceNote = readFileSync(receipt.sourceNote, "utf8"); expect(sourceNote).toContain("完整总结"); expect(sourceNote).toContain("00:00:00"); expect(sourceNote).toContain("00:00:19"); expect(sourceNote).toContain("SPEAKER\\_01"); expect(sourceNote).toContain("![[attachments/");
    const first = readFileSync(receipt.cards[0]!, "utf8"); const second = readFileSync(receipt.cards[1]!, "utf8"); expect(first).toContain("linked-knowledge"); expect(second).toContain("evidence-first");
    expect(existsSync(value.sourcePath)).toBe(true); expect(readdirSync(path.join(value.cacheRoot, job.id))).toEqual([]);

    const completedDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(saved.updatedAt));
    const digest = new DailyDigestService({ repository, target: "test:owner", cacheRoot: value.cacheRoot, delivery: { async deliver() { return { messageId: "message", fileMessageId: "file-message", fileKey: "file-key" }; } } });
    await expect(digest.preview(completedDate, signal)).resolves.toMatchObject({ itemCount: 1 });
    const due = new Date(new Date(`${completedDate}T00:00:00.000Z`).getTime() + 26 * 60 * 60_000); const timers: Array<() => void> = [];
    const scheduler = new DigestScheduler({ send: (date, schedulerSignal) => digest.send(date, schedulerSignal), now: () => due, setTimer(callback) { timers.push(callback); return callback; }, clearTimer() {} }); scheduler.start(); timers.shift()!();
    await expect.poll(() => repository.getDigest(`feishu:test:owner:${completedDate}`)?.status).toBe("sent"); scheduler.stop();
    expect(repository.getDigest(`feishu:test:owner:${completedDate}`)).toMatchObject({ status: "sent", digestDate: completedDate });
  }, 120_000);
});

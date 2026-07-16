import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openDatabase } from "../../src/db/database.js";
import { AppError } from "../../src/domain/errors.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { DailyDigestService, shanghaiDayBounds } from "../../src/notifications/digest.js";

const roots: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-digest-")); roots.push(root);
  const database = openDatabase(path.join(root, "jobs.sqlite")); databases.push(database);
  return { root, database, repository: new JobRepository(database) };
}

function insertJob(database: ReturnType<typeof openDatabase>, input: { id: string; state: "completed" | "failed"; at: string; title: string }) {
  database.prepare(`INSERT INTO jobs (id, source_key, source_json, request_json, source_version, version_hash, state, checkpoint_state, error_json, failed_at, completed_at, publishing_verified, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'v1', 'h1', ?, 'publishing', ?, ?, ?, ?, ?, ?)`)
    .run(input.id, `web:${input.id}`, JSON.stringify({ kind: "web", contentId: input.id, title: input.title, canonicalUrl: `https://example.com/${input.id}?token=hidden`, canProcess: true, media: "text" }), JSON.stringify({ summaryInstructions: "Summarize", obsidian: { project: "Research", tags: [] }, screenshots: { policy: "key", maxCount: 2 } }), input.state, input.state === "failed" ? JSON.stringify({ code: "SOURCE_FAILED", retryable: false, publicMessage: "Source unavailable" }) : null, input.state === "failed" ? input.at : null, input.state === "completed" ? input.at : null, input.state === "completed" ? 1 : 0, input.at, input.at);
  if (input.state === "completed") {
    database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, 'summary', ?, ?, ?)")
      .run(`${input.id}-summary`, input.id, path.join("private", `${input.id}.json`), JSON.stringify({ summary: { abstract: `Conclusion for ${input.title}`, abstractEvidence: [], sections: [], cards: [{ slug: "key-card", title: "Key Card", summary: "Card summary", body: "Body", links: [], provenance: "extracted", evidence: [] }] } }), input.at);
    database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, 'publish_receipt', ?, ?, ?)")
      .run(`${input.id}-receipt`, input.id, path.join("private", `${input.id}-receipt.json`), JSON.stringify({ receipt: { sourceNote: "Research/Sources/item.md", cards: ["Research/Cards/key-card.md"], retainedAttachments: [], verified: true } }), input.at);
  }
}

describe("daily digest", () => {
  it("uses Asia/Shanghai natural-day UTC bounds around midnight", () => {
    expect(shanghaiDayBounds("2026-07-15")).toEqual({ start: "2026-07-14T16:00:00.000Z", end: "2026-07-15T16:00:00.000Z" });
  });

  it("includes 00:05 completion, failures, conclusions, cards and Obsidian paths in preview", async () => {
    const { root, database, repository } = fixture();
    insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Midnight item" });
    insertJob(database, { id: "failed", state: "failed", at: "2026-07-15T02:00:00.000Z", title: "Broken item" });
    insertJob(database, { id: "tomorrow", state: "completed", at: "2026-07-15T16:01:00.000Z", title: "Tomorrow" });
    const service = new DailyDigestService({ repository, target: "chat-a", cacheRoot: root, delivery: { deliver: vi.fn() }, now: () => new Date("2026-07-16T02:00:00.000Z") });

    const preview = await service.preview("2026-07-15", new AbortController().signal);

    expect(preview.itemCount).toBe(2);
    expect(preview.markdown).toContain("Midnight item"); expect(preview.markdown).not.toContain("Tomorrow");
    expect(preview.markdown).toContain("Conclusion for Midnight item"); expect(preview.markdown).toContain("[[Key Card]]");
    expect(preview.markdown).toContain("Research/Sources/item.md"); expect(preview.markdown).toContain("Source unavailable");
    expect(preview.markdown).toContain("https://example.com/done"); expect(preview.markdown).not.toContain("token=hidden");
  });

  it("uses immutable completion time even when later cleanup updates the job", async () => {
    const { root, database, repository } = fixture(); insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Item" }); database.prepare("UPDATE jobs SET completed_at = ?, updated_at = ? WHERE id = 'done'").run("2026-07-14T16:05:00.000Z", "2026-07-16T00:00:00.000Z");
    const service = new DailyDigestService({ repository, target: "chat", cacheRoot: root, delivery: { deliver: vi.fn() } }); expect((await service.preview("2026-07-15", new AbortController().signal)).itemCount).toBe(1);
  });

  it("does not send an empty day and permanently reuses a successful target/date receipt", async () => {
    const { root, database, repository } = fixture(); let attachmentContent = ""; const deliver = vi.fn(async (input: { attachmentPath: string }) => { attachmentContent = readFileSync(input.attachmentPath, "utf8"); return { messageId: "m1", fileMessageId: "m2", fileKey: "f1" }; });
    const service = new DailyDigestService({ repository, target: "chat-a", cacheRoot: root, delivery: { deliver }, now: () => new Date("2026-07-16T02:00:00.000Z") });
    expect(await service.send("2026-07-14", new AbortController().signal)).toMatchObject({ sent: false, empty: true }); expect(deliver).not.toHaveBeenCalled();
    insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Midnight item" });
    const first = await service.send("2026-07-15", new AbortController().signal); const second = await service.send("2026-07-15", new AbortController().signal);
    expect(first).toMatchObject({ digestId: "feishu:chat-a:2026-07-15", sent: true }); expect(second).toEqual(first); expect(deliver).toHaveBeenCalledTimes(1);
    const attachmentPath = (deliver.mock.calls[0]![0] as { attachmentPath: string }).attachmentPath;
    expect(attachmentContent).toContain("Midnight item"); expect(existsSync(attachmentPath)).toBe(false);
  });

  it("uses a lease/CAS claim so concurrent senders deliver only once and records bounded retry", async () => {
    const { root, database, repository } = fixture(); insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Item" });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const deliver = vi.fn(async () => { await gate; return { messageId: "m1", fileMessageId: "m2", fileKey: "f1" }; });
    const options = { repository, target: "chat-a", cacheRoot: root, delivery: { deliver }, now: () => new Date("2026-07-16T02:00:00.000Z") };
    const first = new DailyDigestService(options).send("2026-07-15", new AbortController().signal);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await expect(new DailyDigestService(options).send("2026-07-15", new AbortController().signal)).resolves.toMatchObject({ sent: false, inProgress: true }); release(); await first;
    expect(deliver).toHaveBeenCalledTimes(1);

    const failing = new DailyDigestService({ ...options, target: "chat-b", delivery: { deliver: vi.fn(async () => { throw new AppError({ code: "FEISHU_RATE_LIMIT", retryable: true, publicMessage: "Temporarily unavailable" }); }) } });
    await expect(failing.send("2026-07-15", new AbortController().signal)).rejects.toMatchObject({ code: "FEISHU_RATE_LIMIT" });
    const row = database.prepare("SELECT status, attempts, next_attempt_at, error_json FROM digests WHERE digest_key = ?").get("feishu:chat-b:2026-07-15") as { status: string; attempts: number; next_attempt_at: string; error_json: string };
    expect(row.status).toBe("failed"); expect(row.attempts).toBe(1); expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(new Date("2026-07-16T02:00:00Z").getTime()); expect(row.error_json).not.toContain(root);
  });

  it("creates delivery after claiming so adapters can bind durable step storage to the lease", async () => {
    const { root, database, repository } = fixture(); insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Item" }); const factory = vi.fn(() => ({ deliver: vi.fn(async () => ({ messageId: "m", fileMessageId: "fm", fileKey: "f" })) }));
    const service = new DailyDigestService({ repository, target: "chat", cacheRoot: root, deliveryFactory: factory, now: () => new Date("2026-07-16T02:00:00Z") }); await service.send("2026-07-15", new AbortController().signal);
    expect(factory).toHaveBeenCalledWith({ digestKey: "feishu:chat:2026-07-15", claimToken: expect.any(String) });
  });

  it("marks nonretryable delivery dead and requires explicit manual reset", async () => {
    const { root, database, repository } = fixture(); insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Item" }); const delivery = { deliver: vi.fn(async () => { throw new AppError({ code: "DENIED", retryable: false, publicMessage: "Denied" }); }) };
    const service = new DailyDigestService({ repository, target: "chat", cacheRoot: root, delivery, now: () => new Date("2026-07-16T02:00:00Z") }); await expect(service.send("2026-07-15", new AbortController().signal)).rejects.toMatchObject({ code: "DENIED" }); expect(repository.getDigest("feishu:chat:2026-07-15")?.status).toBe("dead");
    await expect(service.send("2026-07-15", new AbortController().signal)).resolves.toMatchObject({ outcome: "terminal" }); await expect(service.send("2026-07-15", new AbortController().signal, { retryTerminal: true })).rejects.toMatchObject({ code: "DENIED" }); expect(delivery.deliver).toHaveBeenCalledTimes(2);
  });

  it("persists cleanup-only retries and never resends after delivery succeeded", async () => {
    const { root, database, repository } = fixture(); insertJob(database, { id: "done", state: "completed", at: "2026-07-14T16:05:00.000Z", title: "Item" }); let cleanupCalls = 0; const removeFile = vi.fn(async () => { cleanupCalls += 1; if (cleanupCalls === 1) throw new Error("locked"); }); const delivery = { deliver: vi.fn(async () => ({ messageId: "m", fileMessageId: "fm", fileKey: "f" })) }; let now = new Date("2026-07-16T02:00:00Z"); const service = new DailyDigestService({ repository, target: "chat", cacheRoot: root, delivery, removeFile, now: () => now });
    await expect(service.send("2026-07-15", new AbortController().signal)).resolves.toMatchObject({ sent: true, outcome: "cleanup", cleanupPending: true }); expect(repository.getDigest("feishu:chat:2026-07-15")).toMatchObject({ status: "cleanup", attachmentPath: expect.any(String) });
    now = new Date("2026-07-16T02:01:00Z"); await expect(service.send("2026-07-15", new AbortController().signal)).resolves.toMatchObject({ sent: true, outcome: "sent" }); expect(delivery.deliver).toHaveBeenCalledTimes(1); expect(repository.getDigest("feishu:chat:2026-07-15")).toMatchObject({ status: "sent", attachmentPath: null });
  });
});

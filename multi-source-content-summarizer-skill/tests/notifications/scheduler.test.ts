import { describe, expect, it, vi } from "vitest";
import { DigestScheduler, nextShanghaiDigestRun } from "../../src/notifications/scheduler.js";

describe("digest scheduler", () => {
  it("runs the previous Shanghai day at next-day 10:00 using an absolute deadline", () => {
    expect(nextShanghaiDigestRun(new Date("2026-07-15T15:00:00.000Z"))).toEqual({ date: "2026-07-15", at: new Date("2026-07-16T02:00:00.000Z") });
    expect(nextShanghaiDigestRun(new Date("2026-07-16T02:00:01.000Z"))).toEqual({ date: "2026-07-16", at: new Date("2026-07-17T02:00:00.000Z") });
  });

  it("tolerates duplicate timer callbacks and clock rollback through digest idempotency", async () => {
    let now = new Date("2026-07-16T01:59:59.000Z"); const timers: Array<() => void> = []; const send = vi.fn(async () => ({ sent: true }));
    const scheduler = new DigestScheduler({ send, now: () => now, setTimer: (callback) => { timers.push(callback); return callback; }, clearTimer: () => undefined });
    scheduler.start(); expect(timers).toHaveLength(1); now = new Date("2026-07-16T02:00:00.000Z"); timers[0]!(); timers[0]!();
    await vi.waitFor(() => expect(send).toHaveBeenCalled()); expect(send).toHaveBeenCalledTimes(1); expect(new Set(send.mock.calls.map(([date]) => date))).toEqual(new Set(["2026-07-15"])); scheduler.stop();
  });

  it("catches up yesterday on startup and retries the same date without unhandled rejection", async () => {
    let now = new Date("2026-07-16T04:00:00.000Z"); const timers: Array<{ callback: () => void; delay: number }> = []; let attempt = 0;
    const send = vi.fn(async () => { attempt += 1; if (attempt === 1) throw new Error("temporary"); return attempt === 2 ? { sent: false, outcome: "retry", nextAttemptAt: "2026-07-16T04:02:00.000Z" } : { sent: true, outcome: "sent" }; });
    const scheduler = new DigestScheduler({ send, now: () => now, retryDelayMs: 60_000, setTimer: (callback, delay) => { timers.push({ callback, delay }); return callback; }, clearTimer: () => undefined }); scheduler.start();
    expect(timers[0]!.delay).toBe(0); timers.shift()!.callback(); await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1)); expect(send).toHaveBeenLastCalledWith("2026-07-15", expect.any(AbortSignal));
    expect(timers[0]!.delay).toBe(60_000); now = new Date("2026-07-16T04:01:00.000Z"); timers.shift()!.callback(); await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2)); expect(timers[0]!.delay).toBe(60_000);
    now = new Date("2026-07-16T04:02:00.000Z"); timers.shift()!.callback(); await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3)); expect(send.mock.calls.map(([date]) => date)).toEqual(["2026-07-15", "2026-07-15", "2026-07-15"]); scheduler.stop();
  });
});

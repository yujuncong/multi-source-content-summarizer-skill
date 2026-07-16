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
});

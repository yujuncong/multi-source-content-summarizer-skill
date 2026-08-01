import { describe, expect, it, vi } from "vitest";

import { RoundRobinWorker } from "../../src/runtime/round-robin-worker.js";

describe("RoundRobinWorker", () => {
  it("rotates the first queue inspected after each successful run", async () => {
    const first = { runOnce: vi.fn(async () => "single-source") };
    const second = { runOnce: vi.fn(async () => "collection") };
    const worker = new RoundRobinWorker([first, second]);
    const signal = new AbortController().signal;

    await expect(worker.runOnce(signal)).resolves.toBe("single-source");
    await expect(worker.runOnce(signal)).resolves.toBe("collection");

    expect(first.runOnce).toHaveBeenCalledTimes(1);
    expect(second.runOnce).toHaveBeenCalledTimes(1);
  });
});

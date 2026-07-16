import { beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({ rename: vi.fn() }));
vi.mock("node:fs/promises", async (load) => ({ ...await load<typeof import("node:fs/promises")>(), rename: mocked.rename }));

import { renameDirectoryWithRetry } from "../../src/runtime/files.js";

describe("runtime directory publication", () => {
  beforeEach(() => mocked.rename.mockReset());

  it("retries a bounded transient Windows rename failure", async () => {
    mocked.rename.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EPERM" })).mockResolvedValueOnce(undefined);
    await expect(renameDirectoryWithRetry("source", "target", { platform: "win32", delayMs: 0 })).resolves.toBeUndefined();
    expect(mocked.rename).toHaveBeenCalledTimes(2);
  });
});

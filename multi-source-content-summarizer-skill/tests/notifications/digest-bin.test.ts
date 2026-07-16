import { describe, expect, it, vi } from "vitest";
import { runDigestMain } from "../../src/bin/digest.js";

describe("digest process command", () => {
  it("supports safe manual preview/send and schedule modes", async () => {
    const preview = vi.fn(async () => ({ digestId: "d", date: "2026-07-15", itemCount: 1, markdown: "secret body" })); const send = vi.fn(async () => ({ digestId: "d", sent: true })); const output: string[] = [];
    expect(await runDigestMain(["preview", "2026-07-15"], { load: async () => ({ digest: { preview, send } }), output: (line) => output.push(line), error: () => undefined })).toBe(0);
    expect(output.join("\n")).not.toContain("secret body"); expect(preview).toHaveBeenCalledWith("2026-07-15", expect.any(AbortSignal));
    expect(await runDigestMain(["send", "2026-07-15"], { load: async () => ({ digest: { preview, send } }), output: () => undefined, error: () => undefined })).toBe(0); expect(send).toHaveBeenCalledTimes(1);
    expect(await runDigestMain(["send", "2026-07-15", "--retry-terminal"], { load: async () => ({ digest: { preview, send } }), output: () => undefined, error: () => undefined })).toBe(0); expect(send).toHaveBeenLastCalledWith("2026-07-15", expect.any(AbortSignal), { retryTerminal: true });
  });
});

import { describe, expect, it, vi } from "vitest";
import { PinnedHttpTransport, isPublicIp } from "../../src/sources/secure-fetch.js";

describe("pinned public transport", () => {
  it("fails closed for non-global and transition addresses", () => {
    for (const address of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "224.0.0.1", "::", "::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b:1::7f00:1", "2002:7f00:1::", "2001:0000:4136:e378:8000:63bf:3fff:fdd2"]) expect(isPublicIp(address)).toBe(false);
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
  });

  it("pins the validated DNS result into the dial while preserving URL hostname", async () => {
    const dial = vi.fn(async () => new Response("ok", { headers: { "content-type": "text/plain" } }));
    const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], dial });
    await transport.request(new URL("https://example.com/a"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 1000 });
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({ url: expect.objectContaining({ hostname: "example.com" }), address: "93.184.216.34", family: 4 }));
  });

  it("never dials when any DNS answer is not globally routable", async () => {
    const dial = vi.fn(); const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }], dial });
    await expect(transport.request(new URL("https://example.com/a"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 1000 })).rejects.toMatchObject({ code: "SECURE_TRANSPORT_BLOCKED" });
    expect(dial).not.toHaveBeenCalled();
  });

  it("keeps one absolute deadline through a trickling response body", async () => {
    let trickleTimer: NodeJS.Timeout; const dial = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("a")); trickleTimer = setTimeout(() => { controller.enqueue(new TextEncoder().encode("b")); controller.close(); }, 180); }, cancel() { clearTimeout(trickleTimer); } }));
    const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], dial });
    const response = await transport.request(new URL("https://example.com/slow"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 100 });
    await expect(response.text()).rejects.toMatchObject({ code: "SECURE_TRANSPORT_TIMEOUT" });
  });

  it("falls back across bounded verified addresses within the same deadline", async () => {
    const dial = vi.fn(async ({ address }: { address: string }) => { if (address === "93.184.216.34") throw new Error("first failed private-detail"); return new Response("ok"); });
    const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "1.1.1.1", family: 4 }], dial: dial as never });
    await expect((await transport.request(new URL("https://example.com/a"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 1000 })).text()).resolves.toBe("ok"); expect(dial).toHaveBeenCalledTimes(2);
    const excessive = new PinnedHttpTransport({ resolve: async () => Array.from({ length: 17 }, () => ({ address: "1.1.1.1", family: 4 })), dial: vi.fn() });
    await expect(excessive.request(new URL("https://example.com/a"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 1000 })).rejects.toMatchObject({ code: "SECURE_TRANSPORT_BLOCKED" });
  });
  it("enforces the deadline even when a custom dialer ignores AbortSignal", async () => { const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "1.1.1.1", family: 4 }], dial: async () => await new Promise(() => undefined) }); await expect(transport.request(new URL("https://example.com/a"), { method: "GET", headers: {}, signal: new AbortController().signal, timeoutMs: 100 })).rejects.toMatchObject({ code: "SECURE_TRANSPORT_TIMEOUT" }); });
});

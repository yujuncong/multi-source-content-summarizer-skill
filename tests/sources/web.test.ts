import { describe, expect, it, vi } from "vitest";
import { WebConnector } from "../../src/sources/web/connector.js";

const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
describe("public web connector", () => {
  it("extracts readable article text and a safe canonical URL", async () => {
    const html = `<!doctype html><html><head><title>Example</title><link rel="canonical" href="http://example.com/article"></head><body><script>secret()</script><form>login</form><article><h1>Useful article</h1><p>${"Useful public content. ".repeat(20)}</p></article></body></html>`;
    const connector = new WebConnector({ lookup: publicLookup, fetch: async (input) => { expect((input as Request).redirect).toBe("manual"); return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-length": String(html.length) } }); } });
    const acquired = await connector.acquire({ source: "https://example.com/start", signal: new AbortController().signal }, "unused");
    expect(acquired.descriptor.canonicalUrl).toBe("https://example.com/article");
    expect(acquired.text).toContain("Useful public content");
    expect(acquired.text).not.toContain("secret()"); expect(acquired.text).not.toContain("login");
  });

  it("blocks private DNS answers, unsafe redirects, forbidden schemes, oversized and non-HTML responses", async () => {
    const privateDns = new WebConnector({ lookup: async () => [{ address: "169.254.169.254", family: 4 }], fetch: vi.fn() });
    await expect(privateDns.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const mappedPrivateDns = new WebConnector({ lookup: async () => [{ address: "::ffff:7f00:1", family: 6 }], fetch: vi.fn() });
    await expect(mappedPrivateDns.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const redirect = new WebConnector({ lookup: publicLookup, fetch: async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }) });
    await expect(redirect.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    for (const source of ["file:///etc/passwd", "data:text/html,hello", "http://127.0.0.1/a", "https://[::1]/a", "https://[::ffff:7f00:1]/a"]) await expect(new WebConnector({ lookup: publicLookup, fetch: vi.fn() }).inspect({ source, signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const oversized = new WebConnector({ lookup: publicLookup, maxBytes: 10, fetch: async () => new Response("01234567890", { headers: { "content-type": "text/html", "content-length": "11" } }) });
    await expect(oversized.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_RESPONSE_TOO_LARGE" });
    const json = new WebConnector({ lookup: publicLookup, fetch: async () => new Response("{}", { headers: { "content-type": "application/json" } }) });
    await expect(json.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_CONTENT_UNSUPPORTED" });
  });

  it("treats login, CAPTCHA and paywall pages as terminal policy errors", async () => {
    for (const body of ["<html><body>Please log in to continue</body></html>", "<html><body>Verify you are human CAPTCHA</body></html>", "<html><body>Subscribe to continue reading</body></html>"]) {
      const connector = new WebConnector({ lookup: publicLookup, fetch: async () => new Response(body, { headers: { "content-type": "text/html" } }) });
      await expect(connector.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_POLICY_BLOCKED", retryable: false });
    }
  });

  it("bounds DNS resolution and honors cancellation before fetch", async () => {
    const never = async (): Promise<Array<{ address: string; family: number }>> => await new Promise(() => undefined);
    const connector = new WebConnector({ lookup: never, fetch: vi.fn(), timeoutMs: 100 });
    const result = await Promise.race([connector.inspect({ source: "https://example.com/a", signal: new AbortController().signal }).catch((error) => error), new Promise((resolve) => setTimeout(() => resolve("hung"), 250))]);
    expect(result).toMatchObject({ code: "WEB_DNS_FAILED", retryable: true });
    const controller = new AbortController(); const cancelled = connector.inspect({ source: "https://example.com/a", signal: controller.signal }).catch((error) => error); controller.abort();
    await expect(cancelled).resolves.toMatchObject({ code: "WEB_ABORTED", retryable: false });
  });
});

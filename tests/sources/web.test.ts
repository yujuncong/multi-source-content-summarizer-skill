import { describe, expect, it, vi } from "vitest";
import { PinnedHttpTransport, type SecureTransport } from "../../src/sources/secure-fetch.js";
import { WebConnector } from "../../src/sources/web/connector.js";

function fake(handler: (url: URL, options: { method: string }) => Promise<Response>): SecureTransport { return { request: handler as SecureTransport["request"] }; }
describe("public web connector", () => {
  it("extracts readable article text and a safe canonical URL", async () => {
    const html = `<!doctype html><html><head><title>Example</title><link rel="canonical" href="http://example.com/article?access_token=private&signature=signed#secret"></head><body><script>secret()</script><form>login</form><article><h1>Useful article</h1><p>${"Useful public content. ".repeat(20)}</p></article></body></html>`;
    const connector = new WebConnector({ transport: fake(async (_url, options) => { expect(options.method).toBe("GET"); return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-length": String(html.length) } }); }) });
    const acquired = await connector.acquire({ source: "https://example.com/start", signal: new AbortController().signal }, "unused");
    expect(acquired.descriptor.canonicalUrl).toBe("https://example.com/article");
    expect(acquired.text).toContain("Useful public content");
    expect(acquired.text).not.toContain("secret()"); expect(acquired.text).not.toContain("login");
  });

  it("blocks private DNS answers, unsafe redirects, forbidden schemes, oversized and non-HTML responses", async () => {
    const privateDns = new WebConnector({ transport: new PinnedHttpTransport({ resolve: async () => [{ address: "169.254.169.254", family: 4 }], dial: vi.fn() }) });
    await expect(privateDns.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const mappedPrivateDns = new WebConnector({ transport: new PinnedHttpTransport({ resolve: async () => [{ address: "::ffff:7f00:1", family: 6 }], dial: vi.fn() }) });
    await expect(mappedPrivateDns.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const redirect = new WebConnector({ transport: fake(async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } })) });
    await expect(redirect.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    for (const source of ["file:///etc/passwd", "data:text/html,hello", "http://127.0.0.1/a", "https://[::1]/a", "https://[::ffff:7f00:1]/a"]) await expect(new WebConnector({ transport: fake(async () => new Response("unexpected")) }).inspect({ source, signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_SSRF_BLOCKED" });
    const oversized = new WebConnector({ maxBytes: 10, transport: fake(async () => new Response("01234567890", { headers: { "content-type": "text/html", "content-length": "11" } })) });
    await expect(oversized.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_RESPONSE_TOO_LARGE" });
    const json = new WebConnector({ transport: fake(async () => new Response("{}", { headers: { "content-type": "application/json" } })) });
    await expect(json.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_CONTENT_UNSUPPORTED" });
  });

  it("treats login, CAPTCHA and paywall pages as terminal policy errors", async () => {
    for (const body of ["<html><body><form action='/login'><input type='password'></form></body></html>", "<html><body><div class='g-recaptcha'></div></body></html>", "<html><body><aside id='paywall'>Subscribe</aside></body></html>"]) {
      const connector = new WebConnector({ transport: fake(async () => new Response(body, { headers: { "content-type": "text/html" } })) });
      await expect(connector.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_POLICY_BLOCKED", retryable: false });
    }
    for (const status of [401, 403]) { const connector = new WebConnector({ transport: fake(async () => new Response("denied", { status, headers: { "content-type": "text/html" } })) }); await expect(connector.inspect({ source: "https://example.com/a", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_POLICY_BLOCKED", retryable: false }); }
  });

  it("bounds DNS resolution and honors cancellation before fetch", async () => {
    const never = async (): Promise<Array<{ address: string; family: number }>> => await new Promise(() => undefined);
    const connector = new WebConnector({ transport: new PinnedHttpTransport({ resolve: never, dial: vi.fn() }), timeoutMs: 100 });
    const result = await Promise.race([connector.inspect({ source: "https://example.com/a", signal: new AbortController().signal }).catch((error) => error), new Promise((resolve) => setTimeout(() => resolve("hung"), 250))]);
    expect(result).toMatchObject({ code: "WEB_DNS_FAILED", retryable: true });
    const controller = new AbortController(); const cancelled = connector.inspect({ source: "https://example.com/a", signal: controller.signal }).catch((error) => error); controller.abort();
    await expect(cancelled).resolves.toMatchObject({ code: "WEB_ABORTED", retryable: false });
  });

  it("cancels response bodies on redirects and terminal early exits", async () => {
    let cancelled = 0; const body = () => new ReadableStream({ cancel() { cancelled += 1; } }); let call = 0;
    const connector = new WebConnector({ transport: fake(async () => { call += 1; return call === 1 ? new Response(body(), { status: 302, headers: { location: "https://example.com/final" } }) : new Response(body(), { status: 401, headers: { "content-type": "text/html" } }); }) });
    await expect(connector.inspect({ source: "https://example.com/start", signal: new AbortController().signal })).rejects.toMatchObject({ code: "WEB_POLICY_BLOCKED" }); expect(cancelled).toBe(2);
  });
  it("maps caller abort during a trickling body to terminal WEB_ABORTED", async () => {
    const controller = new AbortController(); const transport = new PinnedHttpTransport({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], dial: async () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("<html><article>")); } }), { headers: { "content-type": "text/html" } }) });
    const pending = new WebConnector({ transport, timeoutMs: 1000 }).inspect({ source: "https://example.com/a", signal: controller.signal }); setTimeout(() => controller.abort(), 25);
    await expect(pending).rejects.toMatchObject({ code: "WEB_ABORTED", retryable: false });
  });
});

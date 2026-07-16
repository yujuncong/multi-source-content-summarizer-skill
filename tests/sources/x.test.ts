import { describe, expect, it, vi } from "vitest";
import { XConnector } from "../../src/sources/x/connector.js";

function json(body: unknown, init: ResponseInit = {}): Response { const headers = new Headers(init.headers); headers.set("content-type", "application/json"); return new Response(JSON.stringify(body), { ...init, headers }); }
const root = { data: { id: "1844674407370955161", text: "Root", author_id: "9007199254740993", conversation_id: "1844674407370955161", created_at: "2026-01-01T00:00:00.000Z", attachments: { media_keys: ["3_1"] }, referenced_tweets: [] }, includes: { users: [{ id: "9007199254740993", name: "Author", username: "author" }], media: [{ media_key: "3_1", type: "photo", url: "https://pbs.twimg.com/a.jpg" }], tweets: [] } };

describe("X connector", () => {
  it("uses official v2 fields and bounded pagination while preserving string IDs", async () => {
    const requests: Request[] = []; let searches = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => { const request = input as Request; requests.push(request); const url = new URL(request.url); if (url.pathname.includes("/tweets/184")) return json(root); searches += 1; return searches === 1 ? json({ data: [{ id: "1844674407370955162", text: "Reply", author_id: "2", conversation_id: root.data.id, created_at: "2026-01-01T00:01:00.000Z" }], includes: { users: [], media: [], tweets: [] }, meta: { next_token: "next-1", result_count: 1 } }) : json({ data: [], includes: { users: [], media: [], tweets: [] }, meta: { result_count: 0 } }); });
    const connector = new XConnector({ bearerToken: "super-secret", fetch, maxPages: 3 });
    const acquired = await connector.acquire({ source: `https://x.com/author/status/${root.data.id}`, signal: new AbortController().signal }, "unused");
    expect(acquired.descriptor.contentId).toBe(root.data.id);
    expect(acquired.descriptor.canonicalUrl).toBe(`https://x.com/i/status/${root.data.id}`);
    expect(acquired.text).toContain("Root"); expect(acquired.text).not.toContain("Reply"); expect(acquired.files).toEqual([]);
    expect(acquired.artifacts).toEqual([{ kind: "text", text: expect.stringContaining("Root"), provenance: "platform-api" }]);
    expect(acquired.sourceContext).toEqual({ media: [{ mediaKey: "3_1", type: "photo", url: "https://pbs.twimg.com/a.jpg" }], mediaAcquisition: "metadata-only" });
    expect(requests.every((request) => request.headers.get("authorization") === "Bearer super-secret")).toBe(true);
    const urls = requests.map((request) => new URL(request.url));
    expect(urls.every((url) => url.origin === "https://api.x.com")).toBe(true);
    expect(urls[0]?.searchParams.get("expansions")).toBe("author_id,attachments.media_keys,referenced_tweets.id");
    expect(urls[0]?.searchParams.get("tweet.fields")).toBe("created_at,conversation_id,author_id,attachments,referenced_tweets");
    expect(urls[2]?.searchParams.get("pagination_token")).toBe("next-1");
  });

  it("keeps only the root author thread in stable reference/time order and bounds media metadata", async () => {
    const ownLater = { id: "1844674407370955163", text: "Own later", author_id: root.data.author_id, conversation_id: root.data.id, created_at: "2026-01-01T00:02:00.000Z", referenced_tweets: [{ type: "replied_to", id: root.data.id }], attachments: { media_keys: ["3_2"] } };
    const ownEarlier = { id: "1844674407370955162", text: "Own earlier", author_id: root.data.author_id, conversation_id: root.data.id, created_at: "2026-01-01T00:01:00.000Z", referenced_tweets: [{ type: "replied_to", id: root.data.id }] };
    const hostile = { id: "1844674407370955199", text: "HOSTILE THIRD PARTY", author_id: "2", conversation_id: root.data.id, created_at: "2026-01-01T00:00:30.000Z" };
    const authorDetour = { id: "1844674407370955198", text: "AUTHOR REPLY TO HOSTILE", author_id: root.data.author_id, conversation_id: root.data.id, created_at: "2026-01-01T00:03:00.000Z", referenced_tweets: [{ type: "replied_to", id: hostile.id }] };
    let call = 0;
    const connector = new XConnector({ bearerToken: "token", fetch: async () => {
      call += 1;
      if (call === 1) return json(root);
      return json({ data: [ownLater, hostile, authorDetour, ownEarlier], includes: { media: [{ media_key: "3_2", type: "video", preview_image_url: "https://pbs.twimg.com/v.jpg?token=private#fragment" }] }, meta: { result_count: 4 } });
    } });
    const acquired = await connector.acquire({ source: `https://x.com/a/status/${root.data.id}?token=must-not-persist#private`, signal: new AbortController().signal }, "unused");
    expect(acquired.text).toMatch(/Root[\s\S]*Own earlier[\s\S]*Own later/);
    expect(acquired.text).not.toContain("HOSTILE");
    expect(acquired.text).not.toContain("AUTHOR REPLY TO HOSTILE");
    expect(acquired.sourceContext).toMatchObject({ mediaAcquisition: "metadata-only", media: [{ mediaKey: "3_1" }, { mediaKey: "3_2", url: "https://pbs.twimg.com/v.jpg" }] });
  });

  it("reports deleted posts and strictly maps authorization and rate-limit failures", async () => {
    const deleted = new XConnector({ bearerToken: "token", fetch: async () => json({ errors: [{ title: "Not Found", detail: "deleted" }] }, { status: 404 }) });
    await expect(deleted.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal })).resolves.toMatchObject({ contentId: "123", canProcess: false, reason: "deleted-or-unavailable" });
    for (const [status, code, retryable] of [[401, "X_AUTH_FAILED", false], [403, "X_FORBIDDEN", false], [429, "X_RATE_LIMITED", true]] as const) {
      const connector = new XConnector({ bearerToken: "private", fetch: async () => json({ detail: "private token leaked" }, { status }) });
      await expect(connector.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal })).rejects.toMatchObject({ code, retryable });
      await connector.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal }).catch((error) => expect(error.publicMessage).not.toContain("private"));
    }
  });

  it("rejects pagination loops and terminal login/CAPTCHA responses", async () => {
    let call = 0; const fetch = async () => { call += 1; return call === 1 ? json(root) : json({ data: [], includes: { users: [], media: [], tweets: [] }, meta: { next_token: "same", result_count: 1 } }); };
    await expect(new XConnector({ bearerToken: "token", fetch, maxPages: 3 }).acquire({ source: `https://x.com/a/status/${root.data.id}`, signal: new AbortController().signal }, "unused")).rejects.toMatchObject({ code: "X_PAGINATION_INVALID" });
    const captcha = new XConnector({ bearerToken: "token", fetch: async () => new Response("<html>Log in / CAPTCHA</html>", { status: 200, headers: { "content-type": "text/html" } }) });
    await expect(captcha.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal })).rejects.toMatchObject({ code: "X_POLICY_BLOCKED", retryable: false });
  });

  it("rejects IDs beyond 19 digits and classifies official 200 error envelopes", async () => {
    const connector = new XConnector({ bearerToken: "token", fetch: async () => json({ errors: [{ type: "https://api.x.com/2/problems/resource-not-found", title: "Not Found Error", detail: "Could not find tweet", status: 404, resource_id: "123" }] }) });
    await expect(connector.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal })).resolves.toMatchObject({ canProcess: false, reason: "deleted-or-unavailable" });
    await expect(connector.inspect({ source: "https://x.com/a/status/12345678901234567890", signal: new AbortController().signal })).rejects.toMatchObject({ code: "X_URL_INVALID" });
  });

  it("captures bounded public retry timing from 429 headers", async () => {
    const reset = Math.floor(Date.now() / 1000) + 30; const connector = new XConnector({ bearerToken: "token", fetch: async () => json({ title: "Too Many Requests" }, { status: 429, headers: { "retry-after": "2", "x-rate-limit-reset": String(reset) } }) });
    const error = await connector.inspect({ source: "https://x.com/a/status/123", signal: new AbortController().signal }).catch((value) => value);
    expect(error).toMatchObject({ code: "X_RATE_LIMITED", retryable: true }); expect(error.retryAfterMs).toBe(2000); expect(error.rateLimitResetAt).toBe(reset * 1000);
  });
});

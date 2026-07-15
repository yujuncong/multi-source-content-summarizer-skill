import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../../src/domain/errors.js";
import { BaiduClient, type BaiduFile } from "../../src/sources/baidu/client.js";
import { BaiduConnector } from "../../src/sources/baidu/connector.js";
import { BaiduOAuth, verifyOAuthState, type SecretStore } from "../../src/sources/baidu/oauth.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function temp(): string { const value = mkdtempSync(path.join(tmpdir(), "mscs-baidu-")); roots.push(value); return value; }
function json(body: unknown, init: ResponseInit = {}): Response { return new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...init.headers } }); }
function store(initial: Record<string, string> = {}): SecretStore & { values: Record<string, string> } {
  const values = { ...initial };
  return { values, get: async (key) => values[key], set: async (key, value) => { values[key] = value; } };
}

describe("Baidu OAuth", () => {
  it("uses constant-time state verification and rejects a mismatched state", () => {
    expect(verifyOAuthState("expected-state", "expected-state")).toBe(true);
    expect(verifyOAuthState("expected-state", "expected-statz")).toBe(false);
    expect(verifyOAuthState("short", "much-longer")).toBe(false);
  });

  it("rotates refresh tokens through SecretStore without leaking either token", async () => {
    const secrets = store({ "baidu.refreshToken": "old-refresh-secret" });
    const calls: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return json({ access_token: "new-access-secret", refresh_token: "new-refresh-secret", expires_in: 2592000, scope: "basic,netdisk" });
    });
    const oauth = new BaiduOAuth({ clientId: "client-id", clientSecret: "client-secret", secrets, fetch });
    const token = await oauth.refresh(new AbortController().signal);
    expect(token.accessToken).toBe("new-access-secret");
    expect(secrets.values["baidu.refreshToken"]).toBe("new-refresh-secret");
    expect(calls[0]).not.toContain("old-refresh-secret");
    expect(calls[0]).not.toContain("client-secret");
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });

  it("accepts one matching loopback callback on a random 127.0.0.1 port", async () => {
    const secrets = store();
    const oauth = new BaiduOAuth({
      clientId: "client-id",
      secrets,
      timeoutMs: 2_000,
      fetch: async (_input, init) => {
        expect(String(init?.body)).toContain("grant_type=authorization_code");
        return json({ access_token: "access", refresh_token: "refresh", expires_in: 3600, scope: "basic,netdisk" });
      },
    });
    const token = await oauth.authorize(async (authorizationUrl) => {
      const authorization = new URL(authorizationUrl);
      const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
      expect(redirect.hostname).toBe("127.0.0.1");
      expect(Number(redirect.port)).toBeGreaterThan(0);
      redirect.searchParams.set("code", "one-time-code");
      redirect.searchParams.set("state", authorization.searchParams.get("state")!);
      await fetch(redirect);
    }, new AbortController().signal);
    expect(token.accessToken).toBe("access");
    expect(secrets.values["baidu.refreshToken"]).toBe("refresh");
  });

  it("rejects malformed token JSON and never embeds secrets in the public error", async () => {
    const secrets = store({ "baidu.refreshToken": "private-refresh" });
    const oauth = new BaiduOAuth({ clientId: "client-id", secrets, fetch: async () => json({ access_token: "private-access" }) });
    await expect(oauth.refresh(new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_RESPONSE_INVALID" });
    await oauth.refresh(new AbortController().signal).catch((error: AppError) => expect(error.publicMessage).not.toMatch(/private/));
  });

  it("normalizes SecretStore failures so rotated tokens cannot escape through errors", async () => {
    const secrets: SecretStore = { get: async () => "old-private", set: async (_key, value) => { throw new Error(`failed ${value}`); } };
    const oauth = new BaiduOAuth({ clientId: "client-id", secrets, fetch: async () => json({ access_token: "new-private", refresh_token: "rotated-private", expires_in: 3600, scope: "basic,netdisk" }) });
    const failure = await oauth.refresh(new AbortController().signal).catch((value: unknown) => value);
    expect(failure).toMatchObject({ code: "BAIDU_SECRET_STORE_FAILED", publicMessage: "Baidu credential storage failed" });
    expect(String(failure)).not.toContain("rotated-private");
  });
});

describe("Baidu read-only client", () => {
  it("performs bounded pagination and requires exact path matches", async () => {
    const starts: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input)); starts.push(url.searchParams.get("start") ?? "");
      if (starts.length === 1) return json({ errno: 0, has_more: 1, list: [{ fs_id: 1, path: "/videos/not-target.mp4", server_filename: "not-target.mp4", isdir: 0, size: 3 }] });
      return json({ errno: 0, has_more: 0, list: [{ fs_id: 2, path: "/videos/target.mp4", server_filename: "target.mp4", isdir: 0, size: 5 }] });
    });
    const client = new BaiduClient({ accessToken: "secret-token", fetch, maxPages: 3 });
    await expect(client.findFile({ path: "/videos/target.mp4" }, new AbortController().signal)).resolves.toMatchObject({ fsId: 2, path: "/videos/target.mp4" });
    expect(starts).toEqual(["0", "100"]);
    expect(new URL((fetch.mock.calls[0]?.[0] as Request).url).searchParams.get("access_token")).toBe("secret-token");
  });

  it("detects pagination loops and rejects nonzero business errno", async () => {
    const repeated = vi.fn(async () => json({ errno: 0, has_more: 1, list: [{ fs_id: 3, path: "/x/other.mp4", server_filename: "other.mp4", isdir: 0, size: 1 }] }));
    const loop = new BaiduClient({ accessToken: "token", maxPages: 3, fetch: repeated });
    await expect(loop.findFile({ path: "/x/a.mp4" }, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_PAGINATION_INVALID" });
    expect(repeated).toHaveBeenCalledTimes(2);
    const denied = new BaiduClient({ accessToken: "token", fetch: async () => json({ errno: -6, errmsg: "token secret invalid" }) });
    await expect(denied.findFile({ path: "/x/a.mp4" }, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_API_FAILED", publicMessage: "Baidu Netdisk request failed" });
  });

  it("looks up numeric file IDs exactly through metadata", async () => {
    const fetch = vi.fn(async () => json({ errno: 0, list: [{ fs_id: 77, path: "/v/id.mp4", server_filename: "id.mp4", isdir: 0, size: 4 }] }));
    const client = new BaiduClient({ accessToken: "token", fetch });
    await expect(client.findFile({ fileId: 77 }, new AbortController().signal)).resolves.toMatchObject({ fsId: 77 });
    const requestUrl = new URL((fetch.mock.calls[0]?.[0] as Request).url);
    expect(requestUrl.searchParams.get("method")).toBe("filemetas");
    expect(requestUrl.searchParams.get("fsids")).toBe("[77]");
  });

  it("follows only bounded HTTPS download redirects and atomically verifies bytes and hash", async () => {
    const bytes = new TextEncoder().encode("video");
    const digest = createHash("md5").update(bytes).digest("hex");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("filemetas")) return json({ errno: 0, list: [{ fs_id: 9, path: "/v/a.mp4", server_filename: "a.mp4", isdir: 0, size: bytes.length, md5: digest, dlink: "https://d.pcs.baidu.com/file/9?secret=one" }] });
      if (url.startsWith("https://d.pcs.baidu.com")) return new Response(null, { status: 302, headers: { location: "https://download.baidupcs.com/file/9?secret=two" } });
      return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
    });
    const root = temp();
    const client = new BaiduClient({ accessToken: "access-secret", fetch });
    const file = await client.findFile({ fileId: 9 }, new AbortController().signal);
    const downloaded = await client.download(file, root, new AbortController().signal);
    expect(readFileSync(downloaded, "utf8")).toBe("video");
    expect(readdirSync(root).some((name) => name.endsWith(".partial"))).toBe(false);
  });

  it("rejects expired links, redirects to untrusted hosts, and cleans partial files", async () => {
    const file: BaiduFile = { fsId: 1, path: "/a.mp4", name: "a.mp4", size: 5, dlink: "https://d.pcs.baidu.com/a" };
    for (const response of [
      new Response(null, { status: 403 }),
      new Response(null, { status: 302, headers: { location: "https://evil.example/a" } }),
      new Response("short", { status: 200, headers: { "content-length": "999" } }),
    ]) {
      const root = temp();
      const client = new BaiduClient({ accessToken: "token", fetch: async () => response });
      await expect(client.download(file, root, new AbortController().signal)).rejects.toBeInstanceOf(AppError);
      expect(readdirSync(root)).toEqual([]);
    }
  });

  it("rejects a symlink target directory before download", async () => {
    const root = temp(); const outside = temp(); const linked = path.join(root, "linked"); symlinkSync(outside, linked, "junction");
    const file: BaiduFile = { fsId: 1, path: "/a.mp4", name: "a.mp4", size: 1, dlink: "https://d.pcs.baidu.com/a" };
    const client = new BaiduClient({ accessToken: "token", fetch: async () => new Response("x") });
    await expect(client.download(file, linked, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_PATH_UNSAFE" });
  });

  it("detects target creation immediately before publication and removes its owned partial", async () => {
    const root = temp();
    const file: BaiduFile = { fsId: 1, path: "/a.mp4", name: "a.mp4", size: 1, dlink: "https://d.pcs.baidu.com/a" };
    const client = new BaiduClient({
      accessToken: "token",
      fetch: async () => new Response("x", { headers: { "content-length": "1" } }),
      raceHook: async (phase, target) => { if (phase === "beforeRename") writeFileSync(target, "attacker"); },
    });
    await expect(client.download(file, root, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_PATH_RACE" });
    expect(readdirSync(root).filter((name) => name.endsWith(".partial"))).toEqual([]);
    expect(readFileSync(path.join(root, "a.mp4"), "utf8")).toBe("attacker");
  });
});

describe("Baidu connector notes", () => {
  it("downloads an accessible same-directory sidecar and marks it original", async () => {
    const files: BaiduFile[] = [
      { fsId: 1, path: "/course/lesson.mp4", name: "lesson.mp4", size: 5 },
      { fsId: 2, path: "/course/lesson.md", name: "lesson.md", size: 4 },
    ];
    const client = {
      findFile: vi.fn(async ({ path: filePath }: { path?: string }) => files.find((file) => file.path === filePath)!),
      listDirectory: vi.fn(async () => files),
      download: vi.fn(async (file: BaiduFile, dir: string) => { const target = path.join(dir, file.name); await import("node:fs/promises").then(({ writeFile }) => writeFile(target, file.name)); return target; }),
    };
    const root = temp(); mkdirSync(path.join(root, "job"));
    const connector = new BaiduConnector({ client: client as never });
    const acquired = await connector.acquire({ source: "baidu:path:/course/lesson.mp4", signal: new AbortController().signal }, path.join(root, "job"));
    expect(acquired.noteStrategy).toBe("original");
    expect(acquired.notePath).toMatch(/lesson\.md$/);
    expect(client.download).toHaveBeenCalledTimes(2);
  });

  it("uses only explicit supported note files and otherwise regenerates private player notes", async () => {
    const media: BaiduFile = { fsId: 1, path: "/course/lesson.mp4", name: "lesson.mp4", size: 5 };
    const hidden: BaiduFile = { fsId: 2, path: "/private/note.md", name: "note.md", size: 4 };
    const client = { findFile: vi.fn(async ({ path: filePath }: { path?: string }) => filePath === hidden.path ? hidden : media), listDirectory: vi.fn(async () => [media]), download: vi.fn(async (file: BaiduFile, dir: string) => { const target = path.join(dir, file.name); await import("node:fs/promises").then(({ writeFile }) => writeFile(target, file.name)); return target; }) };
    const root = temp(); mkdirSync(path.join(root, "job"));
    const regenerate = await new BaiduConnector({ client: client as never }).acquire({ source: "baidu:file:1", signal: new AbortController().signal }, path.join(root, "job"));
    expect(regenerate.noteStrategy).toBe("regenerate");
    expect(regenerate.notePath).toBeUndefined();
    const selected = await new BaiduConnector({ client: client as never, explicitNotePath: "/private/note.md" }).acquire({ source: "baidu:file:1", signal: new AbortController().signal }, path.join(root, "job"));
    expect(selected.noteStrategy).toBe("exported");
    expect(client.findFile).toHaveBeenCalledWith({ path: "/private/note.md" }, expect.any(AbortSignal));
  });

  it("rejects unsupported explicit note extensions without downloading", async () => {
    const client = { findFile: vi.fn(), listDirectory: vi.fn(), download: vi.fn() };
    expect(() => new BaiduConnector({ client: client as never, explicitNotePath: "/private/note.html" })).toThrow(expect.objectContaining({ code: "BAIDU_NOTE_UNSUPPORTED" }));
    expect(client.download).not.toHaveBeenCalled();
  });
});

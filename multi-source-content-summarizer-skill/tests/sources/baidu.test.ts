import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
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
const registeredRedirect = "http://127.0.0.1:47831/oauth/baidu/callback";
async function availableRedirect(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createNetServer(); server.once("error", reject); server.listen(0, "127.0.0.1", () => {
      const address = server.address(); if (!address || typeof address === "string") { reject(new Error("no address")); return; }
      server.close(() => resolve(`http://127.0.0.1:${address.port}/oauth/baidu/callback`));
    });
  });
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
    const oauth = new BaiduOAuth({ clientId: "client-id", clientSecret: "client-secret", redirectUri: registeredRedirect, secrets, fetch });
    const token = await oauth.refresh(new AbortController().signal);
    expect(token.accessToken).toBe("new-access-secret");
    expect(secrets.values["baidu.refreshToken"]).toBe("new-refresh-secret");
    expect(calls[0]).not.toContain("old-refresh-secret");
    expect(calls[0]).not.toContain("client-secret");
    const request = fetch.mock.calls[0]?.[0] as Request;
    expect(request.method).toBe("GET");
    expect(new URL(request.url).searchParams.get("refresh_token")).toBe("old-refresh-secret");
    expect(new URL(request.url).searchParams.get("client_secret")).toBe("client-secret");
  });

  it("accepts one matching callback on the pre-registered 127.0.0.1 endpoint", async () => {
    const secrets = store();
    const redirectUri = await availableRedirect();
    const oauth = new BaiduOAuth({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri,
      secrets,
      timeoutMs: 2_000,
      fetch: async (input) => {
        const request = input as Request;
        expect(request.method).toBe("GET");
        expect(new URL(request.url).searchParams.get("grant_type")).toBe("authorization_code");
        expect(new URL(request.url).searchParams.get("client_secret")).toBe("client-secret");
        return json({ access_token: "access", refresh_token: "refresh", expires_in: 3600, scope: "basic,netdisk" });
      },
    });
    const token = await oauth.authorize(async (authorizationUrl) => {
      const authorization = new URL(authorizationUrl);
      const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
      expect(redirect.toString()).toBe(redirectUri);
      redirect.searchParams.set("code", "one-time-code");
      redirect.searchParams.set("state", authorization.searchParams.get("state")!);
      await fetch(redirect);
    }, new AbortController().signal);
    expect(token.accessToken).toBe("access");
    expect(secrets.values["baidu.refreshToken"]).toBe("refresh");
  });

  it("rejects malformed token JSON and never embeds secrets in the public error", async () => {
    const secrets = store({ "baidu.refreshToken": "private-refresh" });
    const oauth = new BaiduOAuth({ clientId: "client-id", clientSecret: "client-secret", redirectUri: registeredRedirect, secrets, fetch: async () => json({ access_token: "private-access" }) });
    await expect(oauth.refresh(new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_RESPONSE_INVALID" });
    await oauth.refresh(new AbortController().signal).catch((error: AppError) => expect(error.publicMessage).not.toMatch(/private/));
  });

  it("normalizes SecretStore failures so rotated tokens cannot escape through errors", async () => {
    const secrets: SecretStore = { get: async () => "old-private", set: async (_key, value) => { throw new Error(`failed ${value}`); } };
    const oauth = new BaiduOAuth({ clientId: "client-id", clientSecret: "client-secret", redirectUri: registeredRedirect, secrets, fetch: async () => json({ access_token: "new-private", refresh_token: "rotated-private", expires_in: 3600, scope: "basic,netdisk" }) });
    const failure = await oauth.refresh(new AbortController().signal).catch((value: unknown) => value);
    expect(failure).toMatchObject({ code: "BAIDU_SECRET_STORE_FAILED", publicMessage: "Baidu credential storage failed" });
    expect(String(failure)).not.toContain("rotated-private");
  });

  it("requires a secret and a pre-registered fixed 127.0.0.1 redirect URI", () => {
    const secrets = store();
    expect(() => new BaiduOAuth({ clientId: "id", clientSecret: "", redirectUri: registeredRedirect, secrets })).toThrow(expect.objectContaining({ code: "BAIDU_CONFIG_INVALID" }));
    expect(() => new BaiduOAuth({ clientId: "id", clientSecret: "secret", redirectUri: "http://localhost:47831/callback", secrets })).toThrow(expect.objectContaining({ code: "BAIDU_CONFIG_INVALID" }));
    expect(() => new BaiduOAuth({ clientId: "id", clientSecret: "secret", redirectUri: "http://127.0.0.1:0/callback", secrets })).toThrow(expect.objectContaining({ code: "BAIDU_CONFIG_INVALID" }));
    expect(() => new BaiduOAuth({ clientId: "id", clientSecret: "secret", redirectUri: registeredRedirect, timeoutMs: Infinity, secrets })).toThrow(expect.objectContaining({ code: "BAIDU_CONFIG_INVALID" }));
  });

  it("does not let an invalid local callback consume the valid OAuth flow", async () => {
    const redirectUri = await availableRedirect(); const secrets = store();
    const oauth = new BaiduOAuth({ clientId: "id", clientSecret: "secret", redirectUri, timeoutMs: 2_000, secrets, fetch: async () => json({ access_token: "access", refresh_token: "refresh", expires_in: 1, scope: "basic,netdisk" }) });
    await expect(oauth.authorize(async (authorizationUrl) => {
      const auth = new URL(authorizationUrl); const callback = new URL(redirectUri);
      callback.searchParams.set("code", "bad-code"); callback.searchParams.set("state", "wrong-state"); expect((await fetch(callback)).status).toBe(400);
      callback.searchParams.set("code", "good-code"); callback.searchParams.set("state", auth.searchParams.get("state")!); expect((await fetch(callback)).status).toBe(200);
    }, new AbortController().signal)).resolves.toMatchObject({ accessToken: "access" });
  });

  it("fails fast when pre-aborted and normalizes a synchronous browser-open failure", async () => {
    const oauth = new BaiduOAuth({ clientId: "id", clientSecret: "secret", redirectUri: await availableRedirect(), secrets: store(), timeoutMs: 2_000, fetch: async () => { throw new Error("not reached"); } });
    const aborted = new AbortController(); aborted.abort(); const opener = vi.fn();
    await expect(oauth.authorize(opener, aborted.signal)).rejects.toMatchObject({ code: "BAIDU_ABORTED" }); expect(opener).not.toHaveBeenCalled();
    await expect(oauth.authorize(() => { throw new Error("browser private details"); }, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_OAUTH_FAILED", publicMessage: "Could not open Baidu authorization" });
  });
});

describe("Baidu read-only client", () => {
  it("performs bounded pagination and requires exact path matches", async () => {
    const starts: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input)); starts.push(url.searchParams.get("start") ?? "");
      if (starts.length === 1) return json({ errno: 0, list: [{ fs_id: 1, path: "/videos/not-target.mp4", server_filename: "not-target.mp4", isdir: 0, size: 3 }, { fs_id: 4, path: "/videos/also-not.mp4", server_filename: "also-not.mp4", isdir: 0, size: 2 }] });
      return json({ errno: 0, list: [{ fs_id: 2, path: "/videos/target.mp4", server_filename: "target.mp4", isdir: 0, size: 5 }] });
    });
    const client = new BaiduClient({ accessToken: "secret-token", fetch, maxPages: 3, pageSize: 2 });
    await expect(client.findFile({ path: "/videos/target.mp4" }, new AbortController().signal)).resolves.toMatchObject({ fsId: 2, path: "/videos/target.mp4" });
    expect(starts).toEqual(["0", "2"]);
    expect(new URL((fetch.mock.calls[0]?.[0] as Request).url).searchParams.get("access_token")).toBe("secret-token");
  });

  it("detects pagination loops and rejects nonzero business errno", async () => {
    const page = [{ fs_id: 3, path: "/x/other.mp4", server_filename: "other.mp4", isdir: 0, size: 1 }];
    const repeated = vi.fn(async () => json({ errno: 0, list: page }));
    const loop = new BaiduClient({ accessToken: "token", maxPages: 3, pageSize: 1, fetch: repeated });
    await expect(loop.findFile({ path: "/x/a.mp4" }, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_PAGINATION_INVALID" });
    expect(repeated).toHaveBeenCalledTimes(2);
    const denied = new BaiduClient({ accessToken: "token", fetch: async () => json({ errno: -6, errmsg: "token secret invalid" }) });
    await expect(denied.findFile({ path: "/x/a.mp4" }, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_API_FAILED", publicMessage: "Baidu Netdisk request failed" });
  });

  it("looks up numeric file IDs exactly through metadata", async () => {
    const fetch = vi.fn(async () => json({ errno: 0, list: [{ fs_id: 77, path: "/v/id.mp4", filename: "id.mp4", isdir: 0, size: 4, dlink: "https://d.pcs.baidu.com/77" }] }));
    const client = new BaiduClient({ accessToken: "token", fetch });
    await expect(client.findFile({ fileId: 77 }, new AbortController().signal)).resolves.toMatchObject({ fsId: 77 });
    const requestUrl = new URL((fetch.mock.calls[0]?.[0] as Request).url);
    expect(requestUrl.searchParams.get("method")).toBe("filemetas");
    expect(requestUrl.searchParams.get("fsids")).toBe("[77]");
    expect(requestUrl.searchParams.get("dlink")).toBe("1");
  });

  it("follows only bounded HTTPS download redirects and atomically verifies bytes and hash", async () => {
    const bytes = new TextEncoder().encode("video");
    const digest = createHash("md5").update(bytes).digest("hex");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("filemetas")) return json({ errno: 0, list: [{ fs_id: 9, path: "/v/a.mp4", filename: "a.mp4", isdir: 0, size: bytes.length, md5: digest, dlink: "https://d.pcs.baidu.com/file/9?secret=one" }] });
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

  it("enforces exact zero-byte metadata size and HTTPS port 443", async () => {
    const empty: BaiduFile = { fsId: 1, path: "/empty.mp4", name: "empty.mp4", size: 0, dlink: "https://d.pcs.baidu.com/empty" };
    const root = temp(); const client = new BaiduClient({ accessToken: "token", fetch: async () => new Response("x", { headers: { "content-length": "1" } }) });
    await expect(client.download(empty, root, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_DOWNLOAD_INVALID" });
    const badPort = new BaiduClient({ accessToken: "token", fetch: async () => new Response("") });
    await expect(badPort.download({ ...empty, dlink: "https://d.pcs.baidu.com:444/empty" }, temp(), new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_REDIRECT_UNSAFE" });
  });

  it("detects target creation immediately before publication and removes its owned partial", async () => {
    const root = temp();
    const file: BaiduFile = { fsId: 1, path: "/a.mp4", name: "a.mp4", size: 1, dlink: "https://d.pcs.baidu.com/a" };
    const client = new BaiduClient({
      accessToken: "token",
      fetch: async () => new Response("x", { headers: { "content-length": "1" } }),
      raceHook: async (phase, target) => { if (phase === "afterTargetCheck") writeFileSync(target, "attacker"); },
    });
    await expect(client.download(file, root, new AbortController().signal)).rejects.toMatchObject({ code: "BAIDU_PATH_RACE" });
    expect(readdirSync(root).filter((name) => name.endsWith(".partial"))).toEqual([]);
    expect(readFileSync(path.join(root, "a.mp4"), "utf8")).toBe("attacker");
  });

  it("rejects invalid numeric safety limits at construction", () => {
    for (const options of [{ timeoutMs: 0 }, { maxPages: Infinity }, { pageSize: 0 }, { maxBytes: -1 }, { maxRedirects: 99 }]) {
      expect(() => new BaiduClient({ accessToken: "token", ...options })).toThrow(expect.objectContaining({ code: "BAIDU_CONFIG_INVALID" }));
    }
  });
});

describe("Baidu connector notes", () => {
  it("uses a stable official public source reference without exposing private Netdisk paths", async () => {
    const file: BaiduFile = { fsId: 42, path: "/private/course/lesson.mp4", name: "lesson.mp4", size: 5 };
    const client = { findFile: vi.fn(async () => file), listDirectory: vi.fn(async () => [file]), download: vi.fn() };
    const inspected = await new BaiduConnector({ client: client as never }).inspect({ source: "baidu:path:/private/course/lesson.mp4", signal: new AbortController().signal });
    expect(inspected.canonicalUrl).toBe("https://pan.baidu.com/disk/main");
    expect(JSON.stringify(inspected)).not.toContain("/private/course");
  });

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

  it("normalizes configured note suffix case and refuses oversized text notes before reading", async () => {
    const media: BaiduFile = { fsId: 1, path: "/course/lesson.mp4", name: "lesson.mp4", size: 1 };
    const note: BaiduFile = { fsId: 2, path: "/course/lesson.MD", name: "lesson.MD", size: 5 };
    const root = temp(); mkdirSync(path.join(root, "job"));
    const client = { findFile: vi.fn(async () => media), listDirectory: vi.fn(async () => [media, note]), download: vi.fn(async (file: BaiduFile, dir: string) => { const target = path.join(dir, file.name); writeFileSync(target, file === note ? "12345" : "x"); return target; }) };
    const connector = new BaiduConnector({ client: client as never, noteSuffixes: [".MD"], maxTextNoteBytes: 4 });
    await expect(connector.acquire({ source: "baidu:file:1", signal: new AbortController().signal }, path.join(root, "job"))).rejects.toMatchObject({ code: "BAIDU_NOTE_TOO_LARGE" });
    expect(client.download).toHaveBeenCalledTimes(1);
  });

  it.each(["pdf", "docx"] as const)("extracts bounded %s sidecar text with provenance", async (format) => {
    const media: BaiduFile = { fsId: 1, path: "/course/lesson.mp4", name: "lesson.mp4", size: 1 }; const note: BaiduFile = { fsId: 2, path: `/course/lesson.${format}`, name: `lesson.${format}`, size: 4 };
    const root = temp(); mkdirSync(path.join(root, "job")); const extract = vi.fn(async () => `${format.toUpperCase()} note evidence`);
    const client = { findFile: vi.fn(async () => media), listDirectory: vi.fn(async () => [media, note]), download: vi.fn(async (file: BaiduFile, dir: string) => { const target = path.join(dir, file.name); writeFileSync(target, "note"); return target; }) };
    const acquired = await new BaiduConnector({ client: client as never, extractDocument: extract }).acquire({ source: "baidu:file:1", signal: new AbortController().signal }, path.join(root, "job"));
    expect(extract).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`\\.${format}$`)), format, undefined);
    expect(acquired.artifacts).toEqual(expect.arrayContaining([{ kind: "text", text: `${format.toUpperCase()} note evidence`, path: expect.stringMatching(new RegExp(`\\.${format}$`)), provenance: "original" }]));
  });

  it.each(["pptx", "xlsx", "png"] as const)(
    "acquires a primary %s file as a structured document artifact",
    async (extension) => {
      const file: BaiduFile = {
        fsId: 11,
        path: `/course/notes.${extension}`,
        name: `notes.${extension}`,
        size: 4,
      };
      const root = temp();
      mkdirSync(path.join(root, "job"));
      const client = {
        findFile: vi.fn(async () => file),
        listDirectory: vi.fn(async () => [file]),
        download: vi.fn(async (_file: BaiduFile, dir: string) => {
          const target = path.join(dir, file.name);
          writeFileSync(target, "note");
          return target;
        }),
      };
      const extractStructured = vi.fn(async (_path: string, format: string) => ({
        format,
        text: format === "image" ? "" : "structured evidence",
        blocks: [],
        degraded: [],
      }));

      const acquired = await new BaiduConnector({
        client: client as never,
        extractStructuredDocument: extractStructured as never,
      }).acquire(
        { source: "baidu:file:11", signal: new AbortController().signal },
        path.join(root, "job"),
      );

      expect(acquired.descriptor.media).toBe("text");
      expect(acquired.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "document",
            format: extension === "png" ? "image" : extension,
          }),
        ]),
      );
    },
  );
});

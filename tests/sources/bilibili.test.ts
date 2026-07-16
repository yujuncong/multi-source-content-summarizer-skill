import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BilibiliConnector } from "../../src/sources/bilibili/connector.js";
import { AppError } from "../../src/domain/errors.js";
import { SafeProcessRunner, type ProcessRunner } from "../../src/sources/process-runner.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function target(): string { const root = mkdtempSync(path.join(tmpdir(), "mscs-bili-")); roots.push(root); const dir = path.join(root, "job"); mkdirSync(dir); return dir; }
const ID = "BV1Q541167Qg";
const publicMetadata = { id: ID, title: "Public lesson", uploader: "Teacher", webpage_url: `https://www.bilibili.com/video/${ID}`, duration: 60, filesize_approx: 1024, availability: "public", subtitles: { en: [{ url: "https://example.invalid/sub.vtt", ext: "vtt" }] } };
function producedPath(args: readonly string[], extension: string): string { const index = args.indexOf("--output"); return args[index + 1]!.replace("%(ext)s", extension); }

describe("Bilibili connector", () => {
  it("passes URL-like arguments literally without invoking a shell", async () => {
    const literal = "https://example.invalid/a?x=1&echo=owned";
    const result = await new SafeProcessRunner().run(process.execPath, ["-e", "process.stdout.write(process.argv[1])", literal], { signal: new AbortController().signal, timeoutMs: 5_000, maxOutputBytes: 1024 });
    expect(result).toMatchObject({ code: 0, stdout: literal, stderr: "" });
  });
  it("uses isolated yt-dlp inspection and subtitle-first acquisition", async () => {
    const dir = target();
    const runner: ProcessRunner = { run: vi.fn(async (_command, args) => {
      if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" };
      writeFileSync(producedPath(args, "en.vtt"), "WEBVTT\n\n00:00.000 --> 00:01.000\nHello");
      return { code: 0, stdout: "", stderr: "" };
    }) };
    const connector = new BilibiliConnector({ runner });
    const result = await connector.acquire({ source: `https://www.bilibili.com/video/${ID}`, signal: new AbortController().signal }, dir);
    expect(result.text).toContain("Hello");
    expect(result.files).toHaveLength(1);
    expect(readFileSync(result.files[0]!, "utf8")).toContain("WEBVTT");
    const calls = vi.mocked(runner.run).mock.calls;
    expect(calls[0]?.[1]).toEqual(expect.arrayContaining(["--no-config-locations", "--ignore-config", "--dump-single-json", "--skip-download"]));
    expect(calls[1]?.[1]).toEqual(expect.arrayContaining(["--write-subs", "--write-auto-subs", "--skip-download"]));
    expect(calls[1]?.[1]).not.toContain("--cookies-from-browser");
  });

  it("downloads public bounded media alongside subtitles only when screenshot evidence is requested", async () => {
    const dir = target(); const calls: string[][] = [];
    const runner: ProcessRunner = { run: vi.fn(async (_command, args) => {
      calls.push(args);
      if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" };
      if (args.includes("--write-subs")) writeFileSync(producedPath(args, "en.vtt"), "WEBVTT\n\n00:00.000 --> 00:01.000\nHello");
      else writeFileSync(producedPath(args, "mp4"), "video");
      return { code: 0, stdout: "", stderr: "" };
    }) };
    const connector = new BilibiliConnector({ runner, maxMediaBytes: 2048 });
    const result = await connector.acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal, intent: { screenshots: { requested: true, maxCount: 3 } } }, dir);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual(expect.arrayContaining(["--write-subs", "--skip-download"]));
    expect(calls[2]).toEqual(expect.arrayContaining(["--max-filesize", "2048", "--no-part", "--no-overwrites"]));
    expect(calls.flat()).not.toContain("--cookies-from-browser");
    expect(result.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "timed-subtitles", format: "vtt", provenance: "platform" }),
      expect.objectContaining({ kind: "media", mediaType: "video", screenshotAuthorized: true }),
    ]));
    expect(result.files).toHaveLength(2);
  });

  it("rejects an audio-only artifact when video frame evidence was requested", async () => {
    const dir = target();
    const runner: ProcessRunner = { run: async (_command, args) => {
      if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" };
      writeFileSync(producedPath(args, args.includes("--write-subs") ? "en.vtt" : "m4a"), args.includes("--write-subs") ? "WEBVTT\n\n00:00.000 --> 00:01.000\nHello" : "audio");
      return { code: 0, stdout: "", stderr: "" };
    } };
    await expect(new BilibiliConnector({ runner, maxMediaBytes: 2048 }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal, intent: { screenshots: { requested: true, maxCount: 1 } } }, dir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
  });

  it("downloads media only after public metadata permission and expected-size checks", async () => {
    const dir = target(); const calls: string[][] = [];
    const runner: ProcessRunner = { run: async (_command, args) => { calls.push(args); if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, subtitles: {}, automatic_captions: {} }), stderr: "" }; writeFileSync(producedPath(args, "mp4"), "video"); return { code: 0, stdout: "", stderr: "" }; } };
    const connector = new BilibiliConnector({ runner, maxMediaBytes: 2048 });
    const result = await connector.acquire({ source: `https://bilibili.com/video/${ID}`, signal: new AbortController().signal }, dir);
    expect(calls[1]).toEqual(expect.arrayContaining(["--max-filesize", "2048", "--no-part", "--no-overwrites"]));
    expect(result.files[0]).toMatch(/bili-[a-f0-9]{24}\.mp4$/);
    expect(readFileSync(result.files[0]!, "utf8")).toBe("video");
  });

  it("rejects oversized subtitle and implausible media artifacts produced by yt-dlp", async () => {
    const subtitleDir = target();
    const subtitleRunner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" }; writeFileSync(producedPath(args, "en.vtt"), "x".repeat(1001)); return { code: 0, stdout: "", stderr: "" }; } };
    await expect(new BilibiliConnector({ runner: subtitleRunner, maxMetadataBytes: 1000 }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, subtitleDir)).rejects.toMatchObject({ code: "BILIBILI_SIZE_UNVERIFIED" });
    const mediaDir = target();
    const mediaRunner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, filesize_approx: 5, subtitles: {} }), stderr: "" }; writeFileSync(producedPath(args, "mp4"), "x".repeat(101)); return { code: 0, stdout: "", stderr: "" }; } };
    await expect(new BilibiliConnector({ runner: mediaRunner, maxMediaBytes: 100 }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, mediaDir)).rejects.toMatchObject({ code: "BILIBILI_SIZE_UNVERIFIED" });
  });

  it("never adopts a pre-existing partial file when yt-dlp produces nothing", async () => {
    const dir = target(); writeFileSync(path.join(dir, "attacker.mp4"), "attacker");
    const runner: ProcessRunner = { run: async (_command, args) => ({ code: 0, stdout: args.includes("--dump-single-json") ? JSON.stringify({ ...publicMetadata, subtitles: {}, filesize: 8 }) : "", stderr: "" }) };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
    expect(readFileSync(path.join(dir, "attacker.mp4"), "utf8")).toBe("attacker");
  });

  it("publishes from staging without replacing an existing final artifact", async () => {
    const dir = target(); const slug = `bili-${createHash("sha256").update(ID).digest("hex").slice(0, 24)}`; writeFileSync(path.join(dir, `${slug}.mp4`), "owner");
    const runner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, subtitles: {} }), stderr: "" }; writeFileSync(producedPath(args, "mp4"), "video"); return { code: 0, stdout: "", stderr: "" }; } };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_PATH_UNSAFE" });
    expect(readFileSync(path.join(dir, `${slug}.mp4`), "utf8")).toBe("owner"); expect(readdirSync(dir)).toEqual([`${slug}.mp4`]);
  });

  it("cleans only newly-created owned artifacts after yt-dlp failure", async () => {
    const dir = target(); writeFileSync(path.join(dir, "keep.txt"), "keep");
    const runner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, subtitles: {}, filesize: 5 }), stderr: "" }; writeFileSync(producedPath(args, "mp4"), "part"); return { code: 1, stdout: "", stderr: "network failed" }; } };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
    expect(readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep");
    expect(readdirSync(dir)).toEqual(["keep.txt"]);
  });

  it("rejects login, paid, DRM, CAPTCHA, unsafe URLs and implicit cookies as terminal policy failures", async () => {
    for (const metadata of [
      { ...publicMetadata, availability: "needs_auth" },
      { ...publicMetadata, availability: "subscriber_only" },
      { ...publicMetadata, _has_drm: true },
    ]) {
      const runner: ProcessRunner = { run: async () => ({ code: 0, stdout: JSON.stringify(metadata), stderr: "" }) };
      await expect(new BilibiliConnector({ runner }).inspect({ source: publicMetadata.webpage_url, signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_POLICY_BLOCKED", retryable: false });
    }
    const captcha: ProcessRunner = { run: async () => ({ code: 1, stdout: "", stderr: "Sign in to confirm you are not a bot; CAPTCHA token-secret" }) };
    await expect(new BilibiliConnector({ runner: captcha }).inspect({ source: publicMetadata.webpage_url, signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_POLICY_BLOCKED", retryable: false, publicMessage: "Bilibili content requires interactive access" });
    const captchaPage: ProcessRunner = { run: async () => ({ code: 0, stdout: "<html>Verify you are human CAPTCHA private-token</html>", stderr: "" }) };
    await expect(new BilibiliConnector({ runner: captchaPage }).inspect({ source: publicMetadata.webpage_url, signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_POLICY_BLOCKED", retryable: false, publicMessage: "Bilibili content requires interactive access" });
    expect(() => new BilibiliConnector({ runner: captcha, cookiesFile: "cookies.txt" })).toThrow(expect.objectContaining({ code: "BILIBILI_CONFIG_INVALID" }));
    await expect(new BilibiliConnector({ runner: captcha }).inspect({ source: "https://evil.example/video/BV1", signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_URL_UNSAFE" });
    const chineseLogin: ProcessRunner = { run: async () => ({ code: 1, stdout: "", stderr: "请先登录后继续，触发人机验证 private-token" }) };
    await expect(new BilibiliConnector({ runner: chineseLogin }).inspect({ source: publicMetadata.webpage_url, signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_POLICY_BLOCKED", retryable: false });
  });

  it("rejects malicious metadata IDs before deriving any filesystem path", async () => {
    const dir = target(); const runner: ProcessRunner = { run: async () => ({ code: 0, stdout: JSON.stringify({ ...publicMetadata, id: "../escape" }), stderr: "" }) };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_RESPONSE_INVALID" });
    expect(() => readFileSync(path.resolve(dir, "..", "escape"))).toThrow();
  });

  it("expands b23 only through the pinned transport and revalidates the destination", async () => {
    const transport = { request: vi.fn(async () => new Response(null, { status: 302, headers: { location: publicMetadata.webpage_url } })) };
    const runner: ProcessRunner = { run: vi.fn(async () => ({ code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" })) };
    await new BilibiliConnector({ runner, transport }).inspect({ source: "https://b23.tv/safe", signal: new AbortController().signal });
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ hostname: "b23.tv" }), expect.objectContaining({ method: "HEAD" }));
    expect(vi.mocked(runner.run).mock.calls[0]?.[1]).toContain(publicMetadata.webpage_url);
    const unsafe = { request: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/private" } }) };
    await expect(new BilibiliConnector({ runner, transport: unsafe }).inspect({ source: "https://b23.tv/unsafe", signal: new AbortController().signal })).rejects.toMatchObject({ code: "BILIBILI_URL_UNSAFE" });
  });

  it("surfaces staging cleanup failure instead of reporting acquisition success", async () => {
    const dir = target(); const runner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" }; writeFileSync(producedPath(args, "en.vtt"), "WEBVTT\ntext"); return { code: 0, stdout: "", stderr: "" }; } };
    const connector = new BilibiliConnector({ runner, cleanupStage: async () => { throw new Error("private cleanup path"); } });
    await expect(connector.acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_CLEANUP_FAILED", publicMessage: "Bilibili staging cleanup failed" });
    expect(readdirSync(dir)).toEqual([]);
  });
  it("leaves staging untouched when process-tree termination is unconfirmed", async () => {
    const cleanupStage = vi.fn(async () => undefined); const runner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" }; throw new AppError({ code: "PROCESS_TREE_TERMINATION_FAILED", retryable: false, publicMessage: "Process tree termination could not be confirmed" }); } };
    await expect(new BilibiliConnector({ runner, cleanupStage }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, target())).rejects.toMatchObject({ code: "PROCESS_TREE_TERMINATION_FAILED" }); expect(cleanupStage).not.toHaveBeenCalled();
  });
});

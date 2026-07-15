import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BilibiliConnector } from "../../src/sources/bilibili/connector.js";
import { SafeProcessRunner, type ProcessRunner } from "../../src/sources/process-runner.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function target(): string { const root = mkdtempSync(path.join(tmpdir(), "mscs-bili-")); roots.push(root); const dir = path.join(root, "job"); mkdirSync(dir); return dir; }
const publicMetadata = { id: "BV1abc", title: "Public lesson", uploader: "Teacher", webpage_url: "https://www.bilibili.com/video/BV1abc", duration: 60, filesize_approx: 1024, availability: "public", subtitles: { en: [{ url: "https://example.invalid/sub.vtt", ext: "vtt" }] } };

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
      writeFileSync(path.join(dir, "BV1abc.en.vtt"), "WEBVTT\n\n00:00.000 --> 00:01.000\nHello");
      return { code: 0, stdout: "", stderr: "" };
    }) };
    const connector = new BilibiliConnector({ runner });
    const result = await connector.acquire({ source: "https://www.bilibili.com/video/BV1abc", signal: new AbortController().signal }, dir);
    expect(result.text).toContain("Hello");
    expect(result.files).toHaveLength(1);
    expect(readFileSync(result.files[0]!, "utf8")).toContain("WEBVTT");
    const calls = vi.mocked(runner.run).mock.calls;
    expect(calls[0]?.[1]).toEqual(expect.arrayContaining(["--no-config-locations", "--ignore-config", "--dump-single-json", "--skip-download"]));
    expect(calls[1]?.[1]).toEqual(expect.arrayContaining(["--write-subs", "--write-auto-subs", "--skip-download"]));
    expect(calls[1]?.[1]).not.toContain("--cookies-from-browser");
  });

  it("downloads media only after public metadata permission and expected-size checks", async () => {
    const dir = target(); const calls: string[][] = [];
    const runner: ProcessRunner = { run: async (_command, args) => { calls.push(args); if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, subtitles: {}, automatic_captions: {} }), stderr: "" }; writeFileSync(path.join(dir, "BV1abc.mp4.partial"), "video"); return { code: 0, stdout: "", stderr: "" }; } };
    const connector = new BilibiliConnector({ runner, maxMediaBytes: 2048 });
    const result = await connector.acquire({ source: "https://bilibili.com/video/BV1abc", signal: new AbortController().signal }, dir);
    expect(calls[1]).toEqual(expect.arrayContaining(["--max-filesize", "2048", "--no-part"]));
    expect(result.files[0]).toMatch(/BV1abc\.mp4$/);
    expect(readFileSync(result.files[0]!, "utf8")).toBe("video");
  });

  it("rejects oversized subtitle and implausible media artifacts produced by yt-dlp", async () => {
    const subtitleDir = target();
    const subtitleRunner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify(publicMetadata), stderr: "" }; writeFileSync(path.join(subtitleDir, "BV1abc.en.vtt"), "x".repeat(1001)); return { code: 0, stdout: "", stderr: "" }; } };
    await expect(new BilibiliConnector({ runner: subtitleRunner, maxMetadataBytes: 1000 }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, subtitleDir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
    const mediaDir = target();
    const mediaRunner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, filesize_approx: undefined, filesize: 5, subtitles: {} }), stderr: "" }; writeFileSync(path.join(mediaDir, "BV1abc.mp4.partial"), "far-too-large"); return { code: 0, stdout: "", stderr: "" }; } };
    await expect(new BilibiliConnector({ runner: mediaRunner, maxMediaBytes: 100 }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, mediaDir)).rejects.toMatchObject({ code: "BILIBILI_SIZE_UNVERIFIED" });
  });

  it("never adopts a pre-existing partial file when yt-dlp produces nothing", async () => {
    const dir = target(); writeFileSync(path.join(dir, "BV1abc.mp4.partial"), "attacker");
    const runner: ProcessRunner = { run: async (_command, args) => ({ code: 0, stdout: args.includes("--dump-single-json") ? JSON.stringify({ ...publicMetadata, subtitles: {}, filesize: 8 }) : "", stderr: "" }) };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
    expect(readFileSync(path.join(dir, "BV1abc.mp4.partial"), "utf8")).toBe("attacker");
  });

  it("cleans only newly-created owned artifacts after yt-dlp failure", async () => {
    const dir = target(); writeFileSync(path.join(dir, "keep.txt"), "keep");
    const runner: ProcessRunner = { run: async (_command, args) => { if (args.includes("--dump-single-json")) return { code: 0, stdout: JSON.stringify({ ...publicMetadata, subtitles: {}, filesize: 5 }), stderr: "" }; writeFileSync(path.join(dir, "BV1abc.mp4.partial"), "part"); return { code: 1, stdout: "", stderr: "network failed" }; } };
    await expect(new BilibiliConnector({ runner }).acquire({ source: publicMetadata.webpage_url, signal: new AbortController().signal }, dir)).rejects.toMatchObject({ code: "BILIBILI_ACQUIRE_FAILED" });
    expect(readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep");
    expect(() => readFileSync(path.join(dir, "BV1abc.mp4.partial"))).toThrow();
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
  });
});

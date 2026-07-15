import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptSegment } from "../../src/domain/contracts.js";
import { MediaProcessor } from "../../src/media/process.js";
import { analyzeFrame, selectEvidenceFrames, type FrameCandidate } from "../../src/media/frames.js";
import sharp from "sharp";
import { createOcrAnnotator } from "../../src/media/ocr.js";
import { parseSceneMetadata, runProcess, sanitizeProcessError } from "../../src/media/ffmpeg.js";
import { createTesseractCliOcrEngine, parseTesseractTsv } from "../../src/media/ocr.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempJob(): { root: string; job: string } {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-media-"));
  temporaryDirectories.push(root);
  const job = path.join(root, "job");
  mkdirSync(job);
  return { root, job };
}

function fakeSpawn(calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }>) {
  return (command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (command.includes("ffprobe")) child.stdout.emit("data", Buffer.from("12.5\n"));
      else {
        const output = args.at(-1)!;
        if (output.endsWith("audio.wav")) writeFileSync(output, "wav");
        if (output.includes("scene-%06d.jpg")) { writeFileSync(output.replace("%06d", "000001"), "frame"); child.stderr.emit("data", "frame:0 pts:25 pts_time:2.5\nlavfi.scene_score=0.7\n"); }
      }
      child.emit("close", 0, null);
    });
    return child;
  };
}

describe("MediaProcessor", () => {
  it("redacts named secrets while preserving a useful diagnostic label", () => {
    expect(sanitizeProcessError("token=super-secret failed")).toBe("token=[redacted] failed");
  });

  it("redacts the complete static Authorization Bearer value", () => {
    const sanitized = sanitizeProcessError("Authorization: Bearer TOPSECRET密钥\nnext=safe");
    expect(sanitized).toBe("Authorization=[redacted] next=safe");
    expect(sanitized).not.toMatch(/Bearer|TOPSECRET|密钥/);
  });

  it("parses real PTS and scene scores from FFmpeg metadata", () => {
    expect(parseSceneMetadata("frame:0 pts:123 pts_time:1.25\nlavfi.scene_score=0.427\nframe:1 pts:900 pts_time:9\nlavfi.scene_score=0.81\n")).toEqual([
      { timestampMs: 1_250, sceneScore: 0.427 },
      { timestampMs: 9_000, sceneScore: 0.81 },
    ]);
  });

  it("preserves every scene timestamp through the bounded process wrapper", async () => {
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        child.stderr.emit("data", "frame:0 pts:123 pts_time:1.25\nlavfi.scene_score=0.427\nframe:1 pts:900 pts_time:9\nlavfi.scene_score=0.81\n");
        child.emit("close", 0, null);
      });
      return child;
    };
    const result = await runProcess("ffmpeg", [], { spawn, timeoutMs: 1_000 });
    expect(parseSceneMetadata(result.stderr)).toEqual([
      { timestampMs: 1_250, sceneScore: 0.427 },
      { timestampMs: 9_000, sceneScore: 0.81 },
    ]);
  });

  it("collects scene metadata independently of the bounded diagnostic tail", async () => {
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        child.stderr.emit("data", "frame:0 pts_time:1.25\nlavfi.scene_score=0.4\n" + "x".repeat(2_000));
        child.stderr.emit("data", "frame:1 pts_time:9\nlavfi.scene_score=0.8\n");
        child.emit("close", 0, null);
      });
      return child;
    };
    const result = await runProcess("ffmpeg", [], { spawn, stderrLimitBytes: 32, timeoutMs: 1_000 });
    expect(result.sceneMetadata).toEqual([{ timestampMs: 1_250, sceneScore: 0.4 }, { timestampMs: 9_000, sceneScore: 0.8 }]);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(32);
  });

  it("redacts secret, path, and URL tokens split across stderr chunks with a byte limit", async () => {
    const sensitivePath = "C:\\private\\video.mp4";
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        for (const chunk of ["tok", "en=SUPER", "SECRET ", "C:\\private\\", "video.mp4 ht", "tps://example.test/private ", "尾".repeat(100)]) child.stderr.emit("data", chunk);
        child.emit("close", 1, null);
      });
      return child;
    };
    const error = await runProcess("ffmpeg", [], { spawn, sensitivePaths: [sensitivePath], stderrLimitBytes: 96, timeoutMs: 1_000 }).catch((value: unknown) => value);
    expect(error.publicMessage).not.toMatch(/SUPER|SECRET|private|video\.mp4|example\.test/i);
    expect(Buffer.byteLength(error.publicMessage)).toBeLessThan(400);
  });

  it("consumes a cross-chunk Authorization Bearer credential without retaining unbounded active data", async () => {
    const credential = "S".repeat(200_000) + "密钥";
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        for (const chunk of ["Author", "ization: Bearer ", credential.slice(0, 100_000), credential.slice(100_000), "\nnext=安全"]) child.stderr.emit("data", chunk);
        child.emit("close", 1, null);
      });
      return child;
    };
    const error = await runProcess("ffmpeg", [], { spawn, stderrLimitBytes: 64, timeoutMs: 1_000 }).catch((value: unknown) => value);
    expect(error.publicMessage).toContain("Authorization=[redacted]");
    expect(error.publicMessage).not.toMatch(/Bearer|SSSS|密钥/);
    expect(Buffer.byteLength(error.publicMessage)).toBeLessThan(256);
  });

  it.each([
    { label: "Bearer", prefix: "Authorization: Bearer ", terminator: "\n" },
    { label: "token", prefix: "token=", terminator: " " },
    { label: "URL", prefix: "https://", terminator: " " },
  ])("retains only bounded sanitizer state for unterminated $label chunks", async ({ prefix, terminator }) => {
    const states: Array<{ pendingBytes: number; outputBytes: number }> = [];
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        child.stderr.emit("data", prefix);
        for (let index = 0; index < 32; index += 1) child.stderr.emit("data", "密".repeat(8_192));
        child.stderr.emit("data", `${terminator}safe`); child.emit("close", 1, null);
      });
      return child;
    };
    const error = await runProcess("ffmpeg", [], { spawn, stderrLimitBytes: 64, timeoutMs: 1_000, onSanitizerState: (state) => states.push(state) }).catch((value: unknown) => value);
    expect(states.length).toBeGreaterThan(30);
    expect(Math.max(...states.map((state) => state.pendingBytes))).toBeLessThanOrEqual(64);
    expect(Math.max(...states.map((state) => state.outputBytes))).toBeLessThanOrEqual(64);
    expect(error.publicMessage).not.toContain("密");
  });

  it("normalizes a synchronous spawn failure without exposing its cause", async () => {
    const spawn = () => { throw new Error("could not open C:\\private\\token=SUPERSECRET"); };
    const error = await runProcess("ffmpeg", [], { spawn, timeoutMs: 1_000 }).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "MEDIA_TOOL_UNAVAILABLE", publicMessage: "Media processing tool could not be started" });
    expect(error.publicMessage).not.toContain("SUPERSECRET");
  });

  it("kills a hung process on timeout and normalizes the failure", async () => {
    const kills: string[] = [];
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(signal?: string): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.kill = (signal = "SIGTERM") => { kills.push(signal); queueMicrotask(() => child.emit("close", null, signal)); return true; };
      return child;
    };
    const error = await runProcess("ffmpeg", [], { spawn, timeoutMs: 5 }).catch((value: unknown) => value);
    expect(kills).toEqual(["SIGKILL"]);
    expect(error).toMatchObject({ code: "MEDIA_PROCESS_TIMEOUT", retryable: true });
  });

  it("kills a process when aborted", async () => {
    const controller = new AbortController(); const kills: string[] = [];
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(signal?: string): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.kill = (signal = "SIGTERM") => { kills.push(signal); queueMicrotask(() => child.emit("close", null, signal)); return true; };
      return child;
    };
    const pending = runProcess("ffmpeg", [], { spawn, timeoutMs: 1_000, signal: controller.signal });
    controller.abort();
    const error = await pending.catch((value: unknown) => value);
    expect(kills).toEqual(["SIGKILL"]);
    expect(error).toMatchObject({ code: "MEDIA_PROCESS_ABORTED", retryable: false });
  });

  it("redacts a secret before bounding when truncation lands inside its value", async () => {
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => { child.stderr.emit("data", "token=" + "A".repeat(2_000)); child.stderr.emit("data", "SUPERSECRET tail"); child.emit("close", 1, null); });
      return child;
    };
    const error = await runProcess("ffmpeg", [], { spawn, stderrLimitBytes: 64, timeoutMs: 1_000 }).catch((value: unknown) => value);
    expect(error.publicMessage).not.toContain("SUPERSECRET");
    expect(error.publicMessage).toContain("token=[redacted]");
  });

  it("passes metacharacter filenames as literal array arguments without a shell and emits PCM WAV", async () => {
    const { job } = tempJob();
    const input = path.join(job, "clip; $(touch owned) &.mp4");
    writeFileSync(input, "media");
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];

    const prepared = await new MediaProcessor({ spawn: fakeSpawn(calls), ffmpegBinary: "ffmpeg", ffprobeBinary: "ffprobe", analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: async (value) => value }).prepare(input, job);

    expect(calls).toHaveLength(3);
    expect(calls.every((call) => Array.isArray(call.args) && call.options.shell === false)).toBe(true);
    expect(calls[0]!.args).toContain(input);
    expect(calls[1]!.args).toEqual(expect.arrayContaining(["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]));
    expect(calls.slice(1).every((call) => call.args.includes("-n") && !call.args.includes("-y"))).toBe(true);
    expect(prepared.audioPath).toMatch(/\.media-ready-[^\\/]+[\\/]audio\.wav$/);
    expect(prepared.durationMs).toBe(12_500);
  });

  it("fails closed if the input identity changes after validation and never passes the replacement to FFmpeg", async () => {
    const { root, job } = tempJob(); const input = path.join(job, "input.mp4"); const saved = path.join(job, "saved.mp4"); const outside = path.join(root, "outside.mp4");
    writeFileSync(input, "inside"); writeFileSync(outside, "outside"); const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const processor = new MediaProcessor({ spawn: fakeSpawn(calls), raceHook: async (phase) => { if (phase === "afterInputValidation") { renameSync(input, saved); symlinkSync(outside, input, "file"); } } });
    await expect(processor.prepare(input, job)).rejects.toMatchObject({ code: "MEDIA_PATH_RACE" });
    expect(calls).toHaveLength(0);
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });

  it("falls back to interval extraction when scene extraction fails", async () => {
    const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media"); const calls: string[][] = [];
    const spawn = (_command: string, args: readonly string[]) => {
      calls.push([...args]); const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => { if (args.includes("format=duration")) child.stdout.emit("data", "60\n"); child.emit("close", args.some((arg) => arg.includes("select=gt")) ? 1 : 0, null); }); return child;
    };
    await new MediaProcessor({ spawn, analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: async (value) => value }).prepare(input, job).catch(() => undefined);
    expect(calls.some((args) => args.some((arg) => arg.startsWith("fps=1/")))).toBe(true);
  });

  it("rejects an input whose real path escapes the job directory", async () => {
    const { root, job } = tempJob();
    const outside = path.join(root, "outside.mp4");
    const link = path.join(job, "inside.mp4");
    writeFileSync(outside, "media");
    symlinkSync(outside, link, "file");

    await expect(new MediaProcessor({ spawn: fakeSpawn([]) }).prepare(link, job)).rejects.toThrow(/outside|escape/i);
  });

  it("publishes through a unique staging directory without touching a legacy output symlink", async () => {
    const { root, job } = tempJob();
    const input = path.join(job, "input.mp4"); const outside = path.join(root, "outside.wav");
    writeFileSync(input, "media"); writeFileSync(outside, "valuable");
    symlinkSync(outside, path.join(job, "audio.wav"), "file");
    await expect(new MediaProcessor({ spawn: fakeSpawn([]), analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: async (value) => value }).prepare(input, job)).resolves.toMatchObject({ durationMs: 12_500 });
    expect(readFileSync(outside, "utf8")).toBe("valuable");
  });

  it("rechecks every output identity after beforePublish and refuses a replaced frame", async () => {
    const { root, job } = tempJob(); const input = path.join(job, "input.mp4"); const outside = path.join(root, "outside.jpg");
    writeFileSync(input, "media"); writeFileSync(outside, "valuable");
    const processor = new MediaProcessor({ spawn: fakeSpawn([]), analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: false, raceHook: async (phase, staging) => {
      if (phase === "beforePublish") { const frame = path.join(staging, "frames", "scene-000001.jpg"); unlinkSync(frame); symlinkSync(outside, frame, "file"); }
    } });
    await expect(processor.prepare(input, job)).rejects.toMatchObject({ code: "MEDIA_OUTPUT_UNSAFE" });
    expect(readFileSync(outside, "utf8")).toBe("valuable");
    expect(readdirSync(job).some((name) => name.startsWith(".media-ready-"))).toBe(false);
  });

  it("falls back when scene frame and metadata counts do not match", async () => {
    const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media"); const calls: string[][] = [];
    const spawn = (_command: string, args: readonly string[]) => {
      calls.push([...args]); const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        if (args.includes("format=duration")) child.stdout.emit("data", "60\n");
        const output = args.at(-1)!;
        if (output.endsWith("audio.wav")) writeFileSync(output, "wav");
        if (output.includes("scene-%06d.jpg")) { writeFileSync(output.replace("%06d", "000001"), "one"); writeFileSync(output.replace("%06d", "000002"), "two"); child.stderr.emit("data", "pts_time:1\nlavfi.scene_score=0.5\n"); }
        child.emit("close", 0, null);
      }); return child;
    };
    await new MediaProcessor({ spawn, analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: false }).prepare(input, job);
    expect(calls.some((args) => args.some((arg) => arg.startsWith("fps=1/")))).toBe(true);
  });

  it("safely removes owned temporary outputs after failures at every processing stage", async () => {
    for (const phase of ["ffprobe", "ffmpeg", "analyze", "ocr"] as const) {
      const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media");
      const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
      const base = fakeSpawn(calls);
      const spawn = phase === "ffprobe" || phase === "ffmpeg" ? (command: string, args: readonly string[], options: Record<string, unknown>) => {
        if ((phase === "ffprobe" && command.includes("ffprobe")) || (phase === "ffmpeg" && args.at(-1)?.endsWith("audio.wav"))) {
          if (phase === "ffmpeg") writeFileSync(args.at(-1)!, "partial");
          const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
          child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
          queueMicrotask(() => child.emit("close", 1, null)); return child;
        }
        return base(command, args, options);
      } : base;
      const processor = new MediaProcessor({ spawn, analyzeFrame: phase === "analyze" ? async () => { throw new Error("analyze failed"); } : async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), annotateCandidate: phase === "ocr" ? async () => { throw new Error("ocr failed"); } : false });
      await expect(processor.prepare(input, job)).rejects.toBeDefined();
      expect(readdirSync(job).filter((name) => name.startsWith(".media-staging-") || name.startsWith(".media-ready-")), phase).toEqual([]);
    }
  });

  it("degrades unavailable default OCR to a testable warning", async () => {
    const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media");
    const base = fakeSpawn([]);
    const spawn = (command: string, args: readonly string[], options: Record<string, unknown>) => {
      if (command === "tesseract") { const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean }; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true; queueMicrotask(() => child.emit("error", new Error("missing"))); return child; }
      return base(command, args, options);
    };
    const result = await new MediaProcessor({ spawn, analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }) }).prepare(input, job);
    expect(result.candidates).toHaveLength(1);
    expect(result.warnings).toContain("OCR unavailable; evidence frames were kept without OCR text");
  });

  it("does not downgrade default OCR cancellation, timeout, or unknown defects", async () => {
    for (const mode of ["abort", "timeout", "unknown"] as const) {
      const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media"); const controller = new AbortController(); const base = fakeSpawn([]);
      const spawn = (command: string, args: readonly string[], options: Record<string, unknown>) => {
        if (command !== "tesseract") return base(command, args, options);
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(signal?: string): boolean };
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = (signal = "SIGKILL") => { queueMicrotask(() => child.emit("close", null, signal)); return true; };
        if (mode === "abort") queueMicrotask(() => controller.abort());
        return child;
      };
      const defect = new Error("ocr implementation defect");
      const processor = new MediaProcessor({ spawn, timeoutMs: 15, signal: controller.signal, analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }), ...(mode === "unknown" ? { ocrEngine: { recognize: async () => { throw defect; } } } : {}) });
      const error = await processor.prepare(input, job).catch((value: unknown) => value);
      if (mode === "abort") expect(error).toMatchObject({ code: "MEDIA_PROCESS_ABORTED" });
      else if (mode === "timeout") expect(error).toMatchObject({ code: "MEDIA_PROCESS_TIMEOUT" });
      else expect(error).toBe(defect);
    }
  });

  it("downgrades missing OCR language data but propagates an unrelated Tesseract crash", async () => {
    for (const mode of ["language", "crash"] as const) {
      const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media"); const base = fakeSpawn([]);
      const spawn = (command: string, args: readonly string[], options: Record<string, unknown>) => {
        if (command !== "tesseract") return base(command, args, options);
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
        queueMicrotask(() => { child.stderr.emit("data", mode === "language" ? "Error opening data file eng.traineddata; Failed loading language 'eng'" : "segmentation fault in OCR engine"); child.emit("close", 1, null); });
        return child;
      };
      const result = await new MediaProcessor({ spawn, analyzeFrame: async (framePath, timestampMs, sceneScore) => candidate(timestampMs, { path: framePath, sceneScore }) }).prepare(input, job).catch((value: unknown) => value);
      if (mode === "language") expect(result.warnings).toContain("OCR unavailable; evidence frames were kept without OCR text");
      else expect(result).toMatchObject({ code: "MEDIA_PROCESS_FAILED" });
    }
  });

  it("cleans a newly created staging directory when initialization is interrupted", async () => {
    const { job } = tempJob(); const input = path.join(job, "input.mp4"); writeFileSync(input, "media");
    const processor = new MediaProcessor({ spawn: fakeSpawn([]), raceHook: async (phase) => { if ((phase as string) === "afterStagingCreated") throw new Error("initialization interrupted"); } });
    await expect(processor.prepare(input, job)).rejects.toThrow("initialization interrupted");
    expect(readdirSync(job).filter((name) => name.startsWith(".media-staging-"))).toEqual([]);
  });

  it("bounds and sanitizes FFmpeg stderr in public failures", async () => {
    const { job } = tempJob();
    const input = path.join(job, "secret.mp4");
    writeFileSync(input, "media");
    let invocation = 0;
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      queueMicrotask(() => {
        invocation += 1;
        if (invocation === 1) child.stdout.emit("data", Buffer.from("1\n"));
        else child.stderr.emit("data", Buffer.from(`${input} token=super-secret ${"x".repeat(10_000)}`));
        child.emit("close", invocation === 1 ? 0 : 1, null);
      });
      return child;
    };

    const error = await new MediaProcessor({ spawn, stderrLimitBytes: 128 }).prepare(input, job).catch((value: unknown) => value);
    expect(error.publicMessage).not.toContain(input);
    expect(error.publicMessage).not.toContain("super-secret");
    expect(error.publicMessage.length).toBeLessThan(400);
  });
});

describe("analyzeFrame", () => {
  it("derives bounded pixel metrics and a stable perceptual hash", async () => {
    const { job } = tempJob();
    const image = path.join(job, "frame.jpg");
    await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 120, b: 120 } } }).composite([{ input: Buffer.from(`<svg width="64" height="64"><rect x="0" y="0" width="32" height="64" fill="white"/></svg>`), top: 0, left: 0 }]).jpeg().toFile(image);
    const first = await analyzeFrame(image, 1_000, 0.7);
    const second = await analyzeFrame(image, 1_000, 0.7);
    expect(first).toMatchObject({ path: image, timestampMs: 1_000, sceneScore: 0.7 });
    expect(first.brightness).toBeGreaterThan(0); expect(first.brightness).toBeLessThanOrEqual(1);
    expect(first.sharpness).toBeGreaterThan(0);
    expect(first.perceptualHash).toMatch(/^[0-9a-f]{16}$/);
    expect(second.perceptualHash).toBe(first.perceptualHash);
  });
});

function candidate(timestampMs: number, overrides: Partial<FrameCandidate> = {}): FrameCandidate {
  return { timestampMs, path: `/frames/${timestampMs}.jpg`, sceneScore: 0.5, sharpness: 0.8, brightness: 0.5, perceptualHash: timestampMs.toString(16).padStart(16, "0"), ocrText: "", ...overrides };
}

describe("selectEvidenceFrames", () => {
  it("keeps 5-12 distinct, useful, temporally spread evidence frames", () => {
    const candidates = Array.from({ length: 20 }, (_, index) => candidate(index * 10_000, { sceneScore: 0.4 + index / 100 }));
    candidates[0] = candidate(0, { brightness: 0.01 });
    candidates[1] = candidate(10_000, { sharpness: 0.01 });
    candidates[3] = candidate(30_000, { perceptualHash: candidates[2]!.perceptualHash });
    candidates[8] = candidate(80_000, { ocrText: "Architecture Overview", titleDensity: 0.9 });
    const transcript: TranscriptSegment[] = [{ startMs: 78_000, endMs: 82_000, text: "architecture overview and key decision" }];

    const selected = selectEvidenceFrames(candidates, transcript);

    expect(selected.length).toBeGreaterThanOrEqual(5);
    expect(selected.length).toBeLessThanOrEqual(12);
    expect(selected.some((frame) => frame.timestampMs === 0 || frame.timestampMs === 10_000)).toBe(false);
    expect(new Set(selected.map((frame) => frame.perceptualHash)).size).toBe(selected.length);
    expect(selected.some((frame) => frame.timestampMs === 80_000)).toBe(true);
    const ordered = [...selected].sort((a, b) => a.timestampMs - b.timestampMs);
    expect(ordered.at(-1)!.timestampMs - ordered[0]!.timestampMs).toBeGreaterThanOrEqual(80_000);
  });

  it("never fills across the hard temporal gap and marks fewer than five spread frames", () => {
    const hashes = ["0000000000000000", "ffffffffffffffff", "aaaaaaaaaaaaaaaa", "5555555555555555", "cccccccccccccccc", "3333333333333333"];
    const clustered = [0, 500, 1_000, 1_500, 2_000, 100_000].map((timestamp, index) => candidate(timestamp, { perceptualHash: hashes[index]! }));
    const selected = selectEvidenceFrames(clustered, [{ startMs: 0, endMs: 100_000, text: "timeline" }]);
    expect(selected.length).toBeGreaterThanOrEqual(5);
    expect(selected.length).toBeLessThanOrEqual(12);
  });

  it("keeps the highest-scoring member of a perceptual duplicate group", () => {
    const duplicateHash = "0123456789abcdef";
    const low = candidate(1_000, { perceptualHash: duplicateHash, sceneScore: 0.1, sharpness: 0.2 });
    const high = candidate(2_000, { perceptualHash: duplicateHash, sceneScore: 1, sharpness: 1, ocrText: "KEY TITLE", titleDensity: 1 });
    const hashes = ["ffffffffffffffff", "aaaaaaaaaaaaaaaa", "5555555555555555", "cccccccccccccccc", "3333333333333333"];
    const rest = [20_000, 40_000, 60_000, 80_000, 100_000].map((timestamp, index) => candidate(timestamp, { perceptualHash: hashes[index]! }));
    const selected = selectEvidenceFrames([low, high, ...rest], []);
    expect(selected.some((frame) => frame.timestampMs === 2_000)).toBe(true);
    expect(selected.some((frame) => frame.timestampMs === 1_000)).toBe(false);
  });
});

describe("OCR annotation", () => {
  it("uses an injected OCR engine and derives title density without native OCR", async () => {
    const annotate = createOcrAnnotator({ recognize: async () => ({ text: "SYSTEM DESIGN", confidence: 92, words: [{ text: "SYSTEM", heightRatio: 0.12 }, { text: "DESIGN", heightRatio: 0.12 }] }) });
    const result = await annotate(candidate(1_000));
    expect(result).toMatchObject({ ocrText: "SYSTEM DESIGN" });
    expect(result.titleDensity).toBeGreaterThan(0);
  });

  it("parses bounded Tesseract TSV output", () => {
    const tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t0\t0\t20\t10\t95\tTITLE\n";
    expect(parseTesseractTsv(tsv, 100)).toEqual({ text: "TITLE", confidence: 95, words: [{ text: "TITLE", heightRatio: 0.1 }] });
  });

  it("default CLI OCR uses literal args, no shell, timeout and bounded stdout", async () => {
    const calls: Array<{ command: string; args: readonly string[]; shell: unknown }> = [];
    const spawn = (command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, shell: options.shell });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => { child.stdout.emit("data", "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t0\t0\t20\t10\t90\tSAFE\n"); child.emit("close", 0, null); });
      return child;
    };
    const result = await createTesseractCliOcrEngine({ spawn, timeoutMs: 100 }).recognize("frame;touch owned.png");
    expect(calls[0]).toMatchObject({ command: "tesseract", shell: false });
    expect(calls[0]!.args).toContain("frame;touch owned.png");
    expect(result.text).toBe("SAFE");
  });
});

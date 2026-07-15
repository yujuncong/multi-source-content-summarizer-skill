import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { TranscriptSegment } from "../../src/domain/contracts.js";
import { MediaProcessor } from "../../src/media/process.js";
import { analyzeFrame, selectEvidenceFrames, type FrameCandidate } from "../../src/media/frames.js";
import sharp from "sharp";
import { createOcrAnnotator } from "../../src/media/ocr.js";
import { sanitizeProcessError } from "../../src/media/ffmpeg.js";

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
      child.emit("close", 0, null);
    });
    return child;
  };
}

describe("MediaProcessor", () => {
  it("redacts named secrets while preserving a useful diagnostic label", () => {
    expect(sanitizeProcessError("token=super-secret failed")).toBe("token=[redacted] failed");
  });

  it("passes metacharacter filenames as literal array arguments without a shell and emits PCM WAV", async () => {
    const { job } = tempJob();
    const input = path.join(job, "clip; $(touch owned) &.mp4");
    writeFileSync(input, "media");
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];

    const prepared = await new MediaProcessor({ spawn: fakeSpawn(calls), ffmpegBinary: "ffmpeg", ffprobeBinary: "ffprobe" }).prepare(input, job);

    expect(calls).toHaveLength(4);
    expect(calls.every((call) => Array.isArray(call.args) && call.options.shell === false)).toBe(true);
    expect(calls[0]!.args).toContain(input);
    expect(calls[1]!.args).toEqual(expect.arrayContaining(["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]));
    expect(prepared.audioPath).toBe(path.join(job, "audio.wav"));
    expect(prepared.durationMs).toBe(12_500);
  });

  it("rejects an input whose real path escapes the job directory", async () => {
    const { root, job } = tempJob();
    const outside = path.join(root, "outside.mp4");
    const link = path.join(job, "inside.mp4");
    writeFileSync(outside, "media");
    symlinkSync(outside, link, "file");

    await expect(new MediaProcessor({ spawn: fakeSpawn([]) }).prepare(link, job)).rejects.toThrow(/outside|escape/i);
  });

  it("rejects a pre-existing symlink at a fixed output path", async () => {
    const { root, job } = tempJob();
    const input = path.join(job, "input.mp4"); const outside = path.join(root, "outside.wav");
    writeFileSync(input, "media"); writeFileSync(outside, "valuable");
    symlinkSync(outside, path.join(job, "audio.wav"), "file");
    await expect(new MediaProcessor({ spawn: fakeSpawn([]) }).prepare(input, job)).rejects.toThrow(/output|symbolic|link/i);
    expect(readFileSync(outside, "utf8")).toBe("valuable");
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
});

describe("OCR annotation", () => {
  it("uses an injected OCR engine and derives title density without native OCR", async () => {
    const annotate = createOcrAnnotator({ recognize: async () => ({ text: "SYSTEM DESIGN", confidence: 92, words: [{ text: "SYSTEM", heightRatio: 0.12 }, { text: "DESIGN", heightRatio: 0.12 }] }) });
    const result = await annotate(candidate(1_000));
    expect(result).toMatchObject({ ocrText: "SYSTEM DESIGN" });
    expect(result.titleDensity).toBeGreaterThan(0);
  });
});

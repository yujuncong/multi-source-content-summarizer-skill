import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

import { AppError } from "../domain/errors.js";
import { runProcess, type SpawnProcess } from "./ffmpeg.js";
import { analyzeFrame, type FrameCandidate } from "./frames.js";
import { createOcrAnnotator, createTesseractCliOcrEngine, type OcrEngine } from "./ocr.js";

export interface PreparedMedia { audioPath: string; durationMs: number; candidates: FrameCandidate[]; warnings: string[] }
export type MediaRacePhase = "afterStagingCreated" | "afterInputValidation" | "beforePublish";
export interface MediaProcessorOptions {
  ffmpegBinary?: string;
  ffprobeBinary?: string;
  spawn?: SpawnProcess;
  stderrLimitBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  analyzeFrame?: (imagePath: string, timestampMs: number, sceneScore: number) => Promise<FrameCandidate>;
  annotateCandidate?: ((candidate: FrameCandidate, signal?: AbortSignal) => Promise<FrameCandidate>) | false;
  ocrEngine?: OcrEngine;
  raceHook?: (phase: MediaRacePhase, path: string) => void | Promise<void>;
}
interface Identity { dev: number; ino: number }
interface Description { name: string; timestampMs: number; sceneScore: number }

function isNested(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}
function identity(stats: { dev: number; ino: number }): Identity { return { dev: stats.dev, ino: stats.ino }; }
function sameIdentity(left: Identity, right: Identity): boolean { return left.dev === right.dev && left.ino === right.ino; }
function intervalTimestamp(name: string, intervalMs: number): number | undefined {
  const match = /^interval-(\d+)\.jpg$/i.exec(name); const index = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(index) && index > 0 ? (index - 1) * intervalMs : undefined;
}

export class MediaProcessor {
  private readonly options: MediaProcessorOptions & { ffmpegBinary: string; ffprobeBinary: string; stderrLimitBytes: number; timeoutMs: number };
  constructor(options: MediaProcessorOptions = {}) {
    this.options = { ...options, ffmpegBinary: options.ffmpegBinary ?? "ffmpeg", ffprobeBinary: options.ffprobeBinary ?? "ffprobe", stderrLimitBytes: options.stderrLimitBytes ?? 8_192, timeoutMs: options.timeoutMs ?? 120_000 };
  }

  async prepare(inputPath: string, jobDir: string): Promise<PreparedMedia> {
    const lexicalJob = path.resolve(jobDir); const jobReal = await realpath(lexicalJob);
    const jobStats = await lstat(lexicalJob);
    if (jobStats.isSymbolicLink() || !jobStats.isDirectory() || jobReal !== lexicalJob) throw new AppError({ code: "MEDIA_PATH_UNSAFE", retryable: false, publicMessage: "Media job directory must be a private real directory" });
    const jobIdentity = identity(jobStats);
    const lexicalInput = path.resolve(inputPath); const inputReal = await realpath(lexicalInput); const inputStats = await lstat(lexicalInput);
    if (!isNested(inputReal, jobReal) || inputStats.isSymbolicLink() || !inputStats.isFile()) throw new AppError({ code: "MEDIA_PATH_ESCAPE", retryable: false, publicMessage: "Media input is outside the private job directory" });
    const inputIdentity = identity(inputStats);
    let staging: string | undefined; let stagingIdentity: Identity | undefined; let ownedRoot: string | undefined;
    try {
      staging = await mkdtemp(path.join(jobReal, ".media-staging-")); ownedRoot = staging;
      stagingIdentity = identity(await lstat(staging));
      await this.options.raceHook?.("afterStagingCreated", staging);
      const frames = path.join(staging, "frames"); await mkdir(frames, { mode: 0o700 });
      const audioPath = path.join(staging, "audio.wav");
      await this.options.raceHook?.("afterInputValidation", inputReal);
      await this.assertIdentity(lexicalJob, jobReal, jobIdentity); await this.assertIdentity(lexicalInput, inputReal, inputIdentity); await this.assertIdentity(staging, staging, stagingIdentity);
      const common = { spawn: this.options.spawn, stderrLimitBytes: this.options.stderrLimitBytes, sensitivePaths: [lexicalInput, inputReal, jobReal, staging], timeoutMs: this.options.timeoutMs, signal: this.options.signal };
      const metadata = await runProcess(this.options.ffprobeBinary, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputReal], common);
      const durationSeconds = Number.parseFloat(metadata.stdout.trim());
      if (!Number.isFinite(durationSeconds) || durationSeconds < 0) throw new AppError({ code: "MEDIA_METADATA_INVALID", retryable: false, publicMessage: "Media duration metadata was invalid" });
      await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
      await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", audioPath], common);
      await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
      const scenePattern = path.join(frames, "scene-%06d.jpg");
      let sceneMetadata: Awaited<ReturnType<typeof runProcess>>["sceneMetadata"] = []; let sceneOverflow = false;
      try {
        const scene = await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vf", "select=gt(scene\\,0.25),metadata=print:key=lavfi.scene_score", "-fps_mode", "vfr", scenePattern], common);
        sceneMetadata = scene.sceneMetadata; sceneOverflow = scene.sceneMetadataOverflow;
      } catch (error) { if (!(error instanceof AppError) || error.code === "MEDIA_PROCESS_ABORTED" || error.code === "MEDIA_PROCESS_TIMEOUT") throw error; }
      await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
      let frameNames = (await readdir(frames)).filter((name) => /^scene-\d+\.jpg$/i.test(name)).sort();
      const descriptions: Description[] = [];
      if (!sceneOverflow && frameNames.length > 0 && frameNames.length === sceneMetadata.length) {
        for (let index = 0; index < frameNames.length; index += 1) descriptions.push({ name: frameNames[index]!, ...sceneMetadata[index]! });
      } else {
        for (const name of frameNames) { const frame = path.join(frames, name); await this.assertRegular(frame, staging); await unlink(frame); }
        const intervalSeconds = Math.max(5, Math.min(30, Math.ceil(durationSeconds / 12)));
        await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vf", `fps=1/${intervalSeconds}`, path.join(frames, "interval-%06d.jpg")], common);
        await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
        frameNames = (await readdir(frames)).filter((name) => /^interval-\d+\.jpg$/i.test(name)).sort();
        for (const name of frameNames) { const timestampMs = intervalTimestamp(name, intervalSeconds * 1000); if (timestampMs !== undefined) descriptions.push({ name, timestampMs, sceneScore: 0 }); }
      }
      const audioIdentity = await this.assertRegular(audioPath, staging);
      const frameIdentities = new Map<string, Identity>();
      for (const description of descriptions) frameIdentities.set(description.name, await this.assertRegular(path.join(frames, description.name), staging));
      await this.options.raceHook?.("beforePublish", staging);
      await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
      await this.assertRegular(audioPath, staging, audioIdentity);
      for (const [name, outputIdentity] of frameIdentities) await this.assertRegular(path.join(frames, name), staging, outputIdentity);
      const ready = path.join(jobReal, `.media-ready-${randomUUID()}`);
      await rename(staging, ready); ownedRoot = ready;
      await this.assertIdentity(ready, ready, stagingIdentity);
      await this.assertRegular(path.join(ready, "audio.wav"), ready, audioIdentity);
      for (const [name, outputIdentity] of frameIdentities) await this.assertRegular(path.join(ready, "frames", name), ready, outputIdentity);
      const frameAnalyzer = this.options.analyzeFrame ?? analyzeFrame;
      const explicitAnnotator = typeof this.options.annotateCandidate === "function" ? this.options.annotateCandidate : undefined;
      const defaultAnnotator = this.options.annotateCandidate === undefined ? createOcrAnnotator(this.options.ocrEngine ?? createTesseractCliOcrEngine({ spawn: this.options.spawn, timeoutMs: Math.min(this.options.timeoutMs, 30_000) })) : undefined;
      const candidates: FrameCandidate[] = []; const warnings: string[] = [];
      for (const description of descriptions) {
        const framePath = path.join(ready, "frames", description.name);
        const analyzed = await frameAnalyzer(framePath, description.timestampMs, description.sceneScore);
        if (explicitAnnotator) candidates.push(await explicitAnnotator(analyzed, this.options.signal));
        else if (defaultAnnotator) {
          try { candidates.push(await defaultAnnotator(analyzed, this.options.signal)); }
          catch (error) {
            const missingLanguage = error instanceof AppError && error.code === "MEDIA_PROCESS_FAILED" && /error opening data file|failed loading language|couldn'?t load any languages|traineddata/i.test(error.publicMessage);
            if (!(error instanceof AppError) || (error.code !== "MEDIA_TOOL_UNAVAILABLE" && !missingLanguage)) throw error;
            candidates.push(analyzed); if (!warnings.length) warnings.push("OCR unavailable; evidence frames were kept without OCR text");
          }
        } else candidates.push(analyzed);
      }
      return { audioPath: path.join(ready, "audio.wav"), durationMs: Math.round(durationSeconds * 1000), candidates, warnings };
    } catch (error) {
      if (ownedRoot && stagingIdentity) await this.cleanupOwned(ownedRoot, stagingIdentity);
      throw error;
    }
  }

  private async assertIdentities(jobPath: string, jobReal: string, jobIdentity: Identity, staging: string, stagingIdentity: Identity, inputPath: string, inputReal: string, inputIdentity: Identity): Promise<void> {
    await this.assertIdentity(jobPath, jobReal, jobIdentity); await this.assertIdentity(staging, staging, stagingIdentity); await this.assertIdentity(inputPath, inputReal, inputIdentity);
  }
  private async assertIdentity(lexicalPath: string, expectedReal: string, expected: Identity): Promise<void> {
    try {
      const actualReal = await realpath(lexicalPath); const stats = await lstat(lexicalPath);
      if (stats.isSymbolicLink() || actualReal !== expectedReal || !sameIdentity(identity(stats), expected)) throw new Error("identity changed");
    } catch (cause) { throw new AppError({ code: "MEDIA_PATH_RACE", retryable: false, publicMessage: "Media path identity changed during processing", cause }); }
  }
  private async assertRegular(filePath: string, root: string, expected?: Identity): Promise<Identity> {
    const stats = await lstat(filePath); const resolved = await realpath(filePath);
    const actual = identity(stats);
    if (!stats.isFile() || stats.isSymbolicLink() || !isNested(resolved, root) || (expected && !sameIdentity(actual, expected))) throw new AppError({ code: "MEDIA_OUTPUT_UNSAFE", retryable: false, publicMessage: "Media staging output was unsafe" });
    return actual;
  }
  private async cleanupOwned(root: string, expected: Identity): Promise<void> {
    try {
      await this.assertIdentity(root, root, expected);
      const frames = path.join(root, "frames");
      let hasFrames = true; let names: string[] = [];
      try {
        const frameStats = await lstat(frames); if (!frameStats.isDirectory() || frameStats.isSymbolicLink()) return;
        names = await readdir(frames);
        for (const name of names) {
          if (!/^(?:scene|interval)-\d+\.jpg$/i.test(name)) return;
          await this.assertRegular(path.join(frames, name), root);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") hasFrames = false; else return;
      }
      let hasAudio = true; try { await this.assertRegular(path.join(root, "audio.wav"), root); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") hasAudio = false; else return; }
      for (const name of names) await unlink(path.join(frames, name));
      if (hasFrames) await rmdir(frames); if (hasAudio) await unlink(path.join(root, "audio.wav")); await rmdir(root);
    } catch { /* retain anything whose ownership cannot be proven */ }
  }
}

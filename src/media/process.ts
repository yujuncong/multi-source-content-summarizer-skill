import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename } from "node:fs/promises";
import path from "node:path";

import { AppError } from "../domain/errors.js";
import { parseSceneMetadata, runProcess, type SpawnProcess } from "./ffmpeg.js";
import { analyzeFrame, type FrameCandidate } from "./frames.js";
import { createOcrAnnotator, createTesseractCliOcrEngine } from "./ocr.js";

export interface PreparedMedia { audioPath: string; durationMs: number; candidates: FrameCandidate[] }
export type MediaRacePhase = "afterInputValidation" | "beforePublish";
export interface MediaProcessorOptions {
  ffmpegBinary?: string;
  ffprobeBinary?: string;
  spawn?: SpawnProcess;
  stderrLimitBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  analyzeFrame?: (imagePath: string, timestampMs: number, sceneScore: number) => Promise<FrameCandidate>;
  annotateCandidate?: ((candidate: FrameCandidate, signal?: AbortSignal) => Promise<FrameCandidate>) | false;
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
    const staging = await mkdtemp(path.join(jobReal, ".media-staging-"));
    const stagingIdentity = identity(await lstat(staging));
    const frames = path.join(staging, "frames"); await mkdir(frames, { mode: 0o700 });
    const audioPath = path.join(staging, "audio.wav");
    await this.options.raceHook?.("afterInputValidation", inputReal);
    await this.assertIdentity(lexicalJob, jobReal, jobIdentity);
    await this.assertIdentity(lexicalInput, inputReal, inputIdentity);
    await this.assertIdentity(staging, staging, stagingIdentity);

    const common = { spawn: this.options.spawn, stderrLimitBytes: this.options.stderrLimitBytes, sensitivePaths: [lexicalInput, inputReal, jobReal, staging], timeoutMs: this.options.timeoutMs, signal: this.options.signal };
    const metadata = await runProcess(this.options.ffprobeBinary, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputReal], common);
    const durationSeconds = Number.parseFloat(metadata.stdout.trim());
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) throw new AppError({ code: "MEDIA_METADATA_INVALID", retryable: false, publicMessage: "Media duration metadata was invalid" });
    await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
    await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", audioPath], common);

    await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
    const scenePattern = path.join(frames, "scene-%06d.jpg");
    let sceneMetadata: ReturnType<typeof parseSceneMetadata> = [];
    try {
      const scene = await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vf", "select=gt(scene\\,0.25),metadata=print:key=lavfi.scene_score", "-fps_mode", "vfr", scenePattern], common);
      sceneMetadata = parseSceneMetadata(scene.stderr);
    } catch (error) {
      if (!(error instanceof AppError) || error.code === "MEDIA_PROCESS_ABORTED" || error.code === "MEDIA_PROCESS_TIMEOUT") throw error;
    }
    await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
    let frameNames = (await readdir(frames)).filter((name) => /^scene-\d+\.jpg$/i.test(name)).sort();
    const descriptions: Description[] = [];
    if (frameNames.length && sceneMetadata.length) {
      for (let index = 0; index < Math.min(frameNames.length, sceneMetadata.length); index += 1) descriptions.push({ name: frameNames[index]!, ...sceneMetadata[index]! });
    } else {
      const intervalSeconds = Math.max(5, Math.min(30, Math.ceil(durationSeconds / 12)));
      await runProcess(this.options.ffmpegBinary, ["-nostdin", "-n", "-i", inputReal, "-vf", `fps=1/${intervalSeconds}`, path.join(frames, "interval-%06d.jpg")], common);
      await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
      frameNames = (await readdir(frames)).filter((name) => /^interval-\d+\.jpg$/i.test(name)).sort();
      for (const name of frameNames) { const timestampMs = intervalTimestamp(name, intervalSeconds * 1000); if (timestampMs !== undefined) descriptions.push({ name, timestampMs, sceneScore: 0 }); }
    }

    await this.assertRegular(audioPath, staging);
    for (const description of descriptions) await this.assertRegular(path.join(frames, description.name), staging);
    await this.options.raceHook?.("beforePublish", staging);
    await this.assertIdentities(lexicalJob, jobReal, jobIdentity, staging, stagingIdentity, lexicalInput, inputReal, inputIdentity);
    const ready = path.join(jobReal, `.media-ready-${randomUUID()}`);
    await rename(staging, ready);
    await this.assertIdentity(ready, ready, stagingIdentity);

    const frameAnalyzer = this.options.analyzeFrame ?? analyzeFrame;
    const annotator = this.options.annotateCandidate === false ? undefined : this.options.annotateCandidate ?? createOcrAnnotator(createTesseractCliOcrEngine({ spawn: this.options.spawn, timeoutMs: Math.min(this.options.timeoutMs, 30_000) }));
    const candidates: FrameCandidate[] = [];
    for (const description of descriptions) {
      const framePath = path.join(ready, "frames", description.name);
      const analyzed = await frameAnalyzer(framePath, description.timestampMs, description.sceneScore);
      candidates.push(annotator ? await annotator(analyzed, this.options.signal) : analyzed);
    }
    return { audioPath: path.join(ready, "audio.wav"), durationMs: Math.round(durationSeconds * 1000), candidates };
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
  private async assertRegular(filePath: string, root: string): Promise<void> {
    const stats = await lstat(filePath); const resolved = await realpath(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || !isNested(resolved, root)) throw new AppError({ code: "MEDIA_OUTPUT_UNSAFE", retryable: false, publicMessage: "Media staging output was unsafe" });
  }
}

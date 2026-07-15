import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { AppError } from "../domain/errors.js";
import { runProcess, type SpawnProcess } from "./ffmpeg.js";
import { analyzeFrame, type FrameCandidate } from "./frames.js";

export interface PreparedMedia { audioPath: string; durationMs: number; candidates: FrameCandidate[] }
export interface MediaProcessorOptions {
  ffmpegBinary?: string;
  ffprobeBinary?: string;
  spawn?: SpawnProcess;
  stderrLimitBytes?: number;
  analyzeFrame?: (imagePath: string, timestampMs: number, sceneScore: number) => Promise<FrameCandidate>;
  annotateCandidate?: (candidate: FrameCandidate) => Promise<FrameCandidate>;
}

function isNested(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function timestampFromFrame(name: string, prefix: string, intervalMs: number): number | undefined {
  const match = name.match(new RegExp(`^${prefix}-(\\d+)\\.jpg$`, "i"));
  if (!match) return undefined;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index > 0 ? (index - 1) * intervalMs : undefined;
}

export class MediaProcessor {
  private readonly options: Required<Pick<MediaProcessorOptions, "ffmpegBinary" | "ffprobeBinary" | "stderrLimitBytes">> & Omit<MediaProcessorOptions, "ffmpegBinary" | "ffprobeBinary" | "stderrLimitBytes">;
  constructor(options: MediaProcessorOptions = {}) {
    this.options = { ffmpegBinary: options.ffmpegBinary ?? "ffmpeg", ffprobeBinary: options.ffprobeBinary ?? "ffprobe", stderrLimitBytes: options.stderrLimitBytes ?? 8_192, ...(options.spawn ? { spawn: options.spawn } : {}), ...(options.analyzeFrame ? { analyzeFrame: options.analyzeFrame } : {}), ...(options.annotateCandidate ? { annotateCandidate: options.annotateCandidate } : {}) };
  }

  async prepare(inputPath: string, jobDir: string): Promise<PreparedMedia> {
    const jobReal = await realpath(jobDir);
    const inputReal = await realpath(inputPath);
    if (!isNested(inputReal, jobReal)) throw new AppError({ code: "MEDIA_PATH_ESCAPE", retryable: false, publicMessage: "Media input is outside the job directory" });
    const framesDir = path.join(jobReal, "frames"); await mkdir(framesDir, { recursive: true });
    const framesReal = await realpath(framesDir);
    if (!isNested(framesReal, jobReal)) throw new AppError({ code: "MEDIA_PATH_ESCAPE", retryable: false, publicMessage: "Media output would escape the job directory" });
    const audioPath = path.join(jobReal, "audio.wav");
    await this.assertSafeExistingOutput(audioPath, jobReal);
    for (const name of await readdir(framesReal)) await this.assertSafeExistingOutput(path.join(framesReal, name), jobReal);
    const common = { spawn: this.options.spawn, stderrLimitBytes: this.options.stderrLimitBytes, sensitivePaths: [inputPath, inputReal, jobReal] };
    const metadata = await runProcess(this.options.ffprobeBinary, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputPath], common);
    const durationSeconds = Number.parseFloat(metadata.stdout.trim());
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) throw new AppError({ code: "MEDIA_METADATA_INVALID", retryable: false, publicMessage: "Media duration metadata was invalid" });
    await runProcess(this.options.ffmpegBinary, ["-nostdin", "-y", "-i", inputPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", audioPath], common);
    await runProcess(this.options.ffmpegBinary, ["-nostdin", "-y", "-i", inputPath, "-vf", "select=gt(scene\\,0.25)", "-vsync", "vfr", path.join(framesReal, "scene-%06d.jpg")], common);
    const intervalSeconds = Math.max(5, Math.min(30, Math.ceil(durationSeconds / 12)));
    await runProcess(this.options.ffmpegBinary, ["-nostdin", "-y", "-i", inputPath, "-vf", `fps=1/${intervalSeconds}`, path.join(framesReal, "interval-%06d.jpg")], common);
    const files = await readdir(framesReal);
    const descriptions = files.flatMap((name): Array<{ timestampMs: number; path: string; sceneScore: number }> => {
      const timestampMs = timestampFromFrame(name, "interval", intervalSeconds * 1000) ?? timestampFromFrame(name, "scene", intervalSeconds * 1000);
      return timestampMs === undefined ? [] : [{ timestampMs, path: path.join(framesReal, name), sceneScore: name.startsWith("scene-") ? 0.8 : 0.2 }];
    });
    const candidates: FrameCandidate[] = [];
    const frameAnalyzer = this.options.analyzeFrame ?? analyzeFrame;
    for (const description of descriptions) {
      await this.assertSafeExistingOutput(description.path, jobReal);
      const analyzed = await frameAnalyzer(description.path, description.timestampMs, description.sceneScore);
      candidates.push(this.options.annotateCandidate ? await this.options.annotateCandidate(analyzed) : analyzed);
    }
    return { audioPath, durationMs: Math.round(durationSeconds * 1000), candidates };
  }

  private async assertSafeExistingOutput(outputPath: string, jobReal: string): Promise<void> {
    try {
      const stats = await lstat(outputPath);
      if (stats.isSymbolicLink()) throw new AppError({ code: "MEDIA_OUTPUT_UNSAFE", retryable: false, publicMessage: "Media output path must not be a symbolic link" });
      const outputReal = await realpath(outputPath);
      if (!isNested(outputReal, jobReal) || !stats.isFile()) throw new AppError({ code: "MEDIA_PATH_ESCAPE", retryable: false, publicMessage: "Media output is outside the job directory" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

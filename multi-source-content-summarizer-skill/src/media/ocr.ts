import sharp from "sharp";

import { AppError } from "../domain/errors.js";
import { runProcess, type SpawnProcess } from "./ffmpeg.js";
import type { FrameCandidate } from "./frames.js";

export interface OcrWord { text: string; heightRatio: number }
export interface OcrResult { text: string; confidence: number; words?: readonly OcrWord[] }
export interface OcrEngine { recognize(imagePath: string, signal?: AbortSignal): Promise<OcrResult> }
export interface TesseractCliOptions { binary?: string; spawn?: SpawnProcess; timeoutMs?: number; outputLimitBytes?: number; language?: string }

export function parseTesseractTsv(tsv: string, imageHeight: number): OcrResult {
  if (!Number.isFinite(imageHeight) || imageHeight <= 0) throw new AppError({ code: "OCR_OUTPUT_INVALID", retryable: false, publicMessage: "OCR image dimensions were invalid" });
  const words: OcrWord[] = []; const confidences: number[] = [];
  for (const line of tsv.split(/\r?\n/).slice(1)) {
    const columns = line.split("\t");
    if (columns.length < 12 || columns[0] !== "5") continue;
    const text = columns.slice(11).join("\t").trim(); const height = Number(columns[9]); const confidence = Number(columns[10]);
    if (!text || !Number.isFinite(height) || height < 0 || !Number.isFinite(confidence) || confidence < 0) continue;
    words.push({ text, heightRatio: Math.min(1, height / imageHeight) }); confidences.push(confidence);
  }
  return { text: words.map((word) => word.text).join(" ").slice(0, 16_384), confidence: confidences.length ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length : 0, words };
}

export function createTesseractCliOcrEngine(options: TesseractCliOptions = {}): OcrEngine {
  return {
    async recognize(imagePath, signal) {
      const metadata = await sharp(imagePath).metadata().catch(() => ({ height: 100 }));
      const result = await runProcess(options.binary ?? "tesseract", [imagePath, "stdout", "-l", options.language ?? "eng", "--psm", "11", "tsv"], {
        spawn: options.spawn,
        timeoutMs: options.timeoutMs ?? 30_000,
        signal,
        stdoutLimitBytes: options.outputLimitBytes ?? 256 * 1024,
        sensitivePaths: [imagePath],
      });
      return parseTesseractTsv(result.stdout, metadata.height ?? 100);
    },
  };
}

export function createOcrAnnotator(engine: OcrEngine): (candidate: FrameCandidate, signal?: AbortSignal) => Promise<FrameCandidate> {
  return async (candidate, signal) => {
    const result = await engine.recognize(candidate.path, signal);
    const words = result.words ?? [];
    const titleWords = words.filter((word) => word.heightRatio >= 0.07).length;
    const confidence = Math.max(0, Math.min(1, result.confidence / 100));
    return { ...candidate, ocrText: result.text.trim(), titleDensity: words.length ? titleWords / words.length * confidence : Math.min(1, result.text.trim().length / 80) * confidence };
  };
}

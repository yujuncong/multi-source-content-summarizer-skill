import type { FrameCandidate } from "./frames.js";

export interface OcrWord { text: string; heightRatio: number }
export interface OcrResult { text: string; confidence: number; words?: readonly OcrWord[] }
export interface OcrEngine { recognize(imagePath: string): Promise<OcrResult> }

export function createOcrAnnotator(engine: OcrEngine): (candidate: FrameCandidate) => Promise<FrameCandidate> {
  return async (candidate) => {
    const result = await engine.recognize(candidate.path);
    const words = result.words ?? [];
    const titleWords = words.filter((word) => word.heightRatio >= 0.07).length;
    const confidence = Math.max(0, Math.min(1, result.confidence / 100));
    return { ...candidate, ocrText: result.text.trim(), titleDensity: words.length ? titleWords / words.length * confidence : Math.min(1, result.text.trim().length / 80) * confidence };
  };
}

import type { FrameEvidence, TranscriptSegment } from "../domain/contracts.js";
import sharp from "sharp";

export interface FrameCandidate {
  timestampMs: number;
  path: string;
  sceneScore: number;
  sharpness: number;
  brightness: number;
  perceptualHash: string;
  ocrText: string;
  titleDensity?: number;
}

export interface RankedEvidenceFrame extends FrameCandidate, FrameEvidence {}

export async function analyzeFrame(imagePath: string, timestampMs: number, sceneScore: number): Promise<FrameCandidate> {
  const { data, info } = await sharp(imagePath).greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  let total = 0; let difference = 0; let hash = 0n; let bit = 0n;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const value = data[y * info.width + x]!; total += value;
      if (x + 1 < info.width) {
        const next = data[y * info.width + x + 1]!;
        difference += Math.abs(value - next);
        if (value > next) hash |= 1n << bit;
        bit += 1n;
      }
      if (y + 1 < info.height) difference += Math.abs(value - data[(y + 1) * info.width + x]!);
    }
  }
  const comparisons = info.height * (info.width - 1) + (info.height - 1) * info.width;
  return {
    timestampMs,
    path: imagePath,
    sceneScore: Math.max(0, Math.min(1, sceneScore)),
    brightness: total / (data.length * 255),
    sharpness: Math.max(0, Math.min(1, difference / (comparisons * 64))),
    perceptualHash: hash.toString(16).padStart(16, "0"),
    ocrText: "",
  };
}

function words(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []));
}

function hamming(left: string, right: string): number {
  if (left.length !== right.length) return Number.POSITIVE_INFINITY;
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = Number.parseInt(left[index]!, 16); const b = Number.parseInt(right[index]!, 16);
    if (Number.isNaN(a) || Number.isNaN(b)) return left === right ? 0 : Number.POSITIVE_INFINITY;
    let xor = a ^ b;
    while (xor) { distance += xor & 1; xor >>>= 1; }
  }
  return distance;
}

function transcriptRelevance(candidate: FrameCandidate, transcript: readonly TranscriptSegment[]): number {
  if (!transcript.length) return 0;
  const ocrWords = words(candidate.ocrText);
  let best = 0;
  for (const segment of transcript) {
    const distance = candidate.timestampMs < segment.startMs ? segment.startMs - candidate.timestampMs : candidate.timestampMs > segment.endMs ? candidate.timestampMs - segment.endMs : 0;
    const proximity = Math.max(0, 1 - distance / 30_000);
    const segmentWords = words(segment.text);
    const overlap = ocrWords.size ? [...ocrWords].filter((word) => segmentWords.has(word)).length / ocrWords.size : 0;
    best = Math.max(best, proximity * 0.6 + overlap * 0.4);
  }
  return best;
}

export function selectEvidenceFrames(candidates: readonly FrameCandidate[], transcript: readonly TranscriptSegment[]): RankedEvidenceFrame[] {
  const useful = candidates
    .filter((candidate) => Number.isFinite(candidate.timestampMs) && candidate.timestampMs >= 0 && candidate.brightness >= 0.08 && candidate.brightness <= 0.92 && candidate.sharpness >= 0.15)
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const scoredAll = useful.map((candidate) => {
    const transcriptScore = transcriptRelevance(candidate, transcript);
    const score = candidate.sceneScore * 0.3 + candidate.sharpness * 0.2 + (candidate.titleDensity ?? Math.min(1, candidate.ocrText.length / 80)) * 0.25 + transcriptScore * 0.25;
    const reason = ["visual uniqueness"];
    if (candidate.sceneScore >= 0.6) reason.push("scene change");
    if ((candidate.titleDensity ?? 0) >= 0.4) reason.push("OCR title");
    if (transcriptScore >= 0.5) reason.push("transcript keypoint");
    return { ...candidate, score, reason };
  }).sort((a, b) => b.score - a.score || a.timestampMs - b.timestampMs);
  const scored: typeof scoredAll = [];
  for (const candidate of scoredAll) {
    if (!scored.some((kept) => hamming(kept.perceptualHash, candidate.perceptualHash) <= 4)) scored.push(candidate);
  }
  if (!scored.length) return [];
  const target = Math.min(12, Math.max(Math.min(5, scored.length), Math.ceil(scored.length / 2)));
  const timelineEnd = Math.max(...scored.map((frame) => frame.timestampMs), ...transcript.map((segment) => segment.endMs), 1);
  const bucketWidth = timelineEnd / target;
  const buckets = new Map<number, (typeof scored)[number]>();
  for (const frame of scored) {
    const bucket = Math.min(target - 1, Math.floor(frame.timestampMs / bucketWidth));
    if (!buckets.has(bucket)) buckets.set(bucket, frame);
  }
  const selected = [...buckets.values()];
  const minimum = Math.min(5, scored.length);
  for (const ratio of [1, 0.75, 0.5, 0.25, 0]) {
    for (const frame of scored) {
      if (selected.length >= minimum) break;
      if (selected.includes(frame)) continue;
      const gap = bucketWidth * ratio;
      if (selected.every((kept) => Math.abs(kept.timestampMs - frame.timestampMs) >= gap)) selected.push(frame);
    }
  }
  if (selected.length < minimum) {
    for (const frame of selected) frame.reason.push("insufficient temporal spread");
  }
  return selected.sort((a, b) => a.timestampMs - b.timestampMs).map((frame) => ({ ...frame, ocrText: frame.ocrText }));
}

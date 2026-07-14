import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { TranscriptSegment, TranscriptionProvider } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertNotAborted, withProviderRetry } from "./openai-client.js";

interface TranscriptionClient { audio: { transcriptions: { create(body: Record<string, unknown>, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown> } } }
export interface TranscriptionOptions { client: TranscriptionClient; model: string; maxChunkBytes?: number; timeoutMs?: number; maxAttempts?: number }
const responseSchema = z.object({ segments: z.array(z.object({ start: z.number().nonnegative(), end: z.number().nonnegative(), text: z.string(), speaker: z.string().optional() })), duration: z.number().positive().optional() });

function boundedAudioChunks(bytes: Buffer, maxBytes: number): Buffer[] {
  if (bytes.length <= maxBytes) return [bytes];
  const canonicalWav = bytes.length >= 44 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE" && bytes.subarray(36, 40).toString("ascii") === "data";
  if (!canonicalWav || maxBytes <= 44) throw new AppError({ code: "AI_MEDIA_NORMALIZATION_REQUIRED", retryable: false, publicMessage: "Oversized audio must be normalized to PCM WAV before transcription" });
  const payloadBytes = maxBytes - 44;
  const result: Buffer[] = [];
  for (let start = 44; start < bytes.length; start += payloadBytes) {
    const payload = bytes.subarray(start, Math.min(start + payloadBytes, bytes.length));
    const header = Buffer.from(bytes.subarray(0, 44));
    header.writeUInt32LE(36 + payload.length, 4);
    header.writeUInt32LE(payload.length, 40);
    result.push(Buffer.concat([header, payload]));
  }
  return result;
}

export function createTranscriptionProvider(options: TranscriptionOptions): TranscriptionProvider {
  const maxBytes = Math.max(1, options.maxChunkBytes ?? 24 * 1024 * 1024);
  return { async transcribe({ mediaPath, signal }) {
    assertNotAborted(signal);
    const bytes = await readFile(mediaPath);
    const output: TranscriptSegment[] = [];
    let offsetMs = 0;
    const chunks = boundedAudioChunks(bytes, maxBytes);
    for (let index = 0; index < chunks.length; index += 1) {
      assertNotAborted(signal);
      const chunk = chunks[index]!;
      const file = new File([Uint8Array.from(chunk)], `${path.basename(mediaPath, path.extname(mediaPath))}-${index}${path.extname(mediaPath) || ".wav"}`);
      const raw = await withProviderRetry(() => options.client.audio.transcriptions.create({ model: options.model, file, response_format: "verbose_json", timestamp_granularities: ["segment"] }, { signal, timeout: options.timeoutMs ?? 120_000 }), { maxAttempts: options.maxAttempts, signal });
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) throw new AppError({ code: "AI_RESPONSE_INVALID", retryable: false, publicMessage: "AI transcription response was invalid" });
      for (const segment of parsed.data.segments) output.push({ startMs: offsetMs + Math.round(segment.start * 1000), endMs: offsetMs + Math.round(segment.end * 1000), text: segment.text, ...(segment.speaker ? { speaker: segment.speaker } : {}) });
      const seconds = parsed.data.duration ?? Math.max(0, ...parsed.data.segments.map((segment) => segment.end));
      offsetMs += Math.round(seconds * 1000);
    }
    return output;
  } };
}

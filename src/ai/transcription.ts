import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type {
  TranscriptSegment,
  TranscriptWord,
  TranscriptionProvider,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertNotAborted, withProviderRetry } from "./openai-client.js";

interface TranscriptionClient {
  audio: {
    transcriptions: {
      create(
        body: Record<string, unknown>,
        options?: { signal?: AbortSignal; timeout?: number },
      ): Promise<unknown>;
    };
  };
}

export interface TranscriptionOptions {
  client: TranscriptionClient;
  model: string;
  maxChunkBytes?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  wordTimestamps?: boolean;
}

const confidenceSchema = z.number().finite().min(0).max(1).optional();
const segmentSchema = z
  .object({
    start: z.number().finite().nonnegative(),
    end: z.number().finite().nonnegative(),
    text: z.string().trim().min(1),
    speaker: z.string().trim().min(1).optional(),
    confidence: confidenceSchema,
  })
  .refine((value) => value.end >= value.start);
const wordSchema = z
  .object({
    start: z.number().finite().nonnegative(),
    end: z.number().finite().nonnegative(),
    word: z.string().trim().min(1),
    probability: confidenceSchema,
    speaker: z.string().trim().min(1).optional(),
  })
  .refine((value) => value.end >= value.start);
const responseSchema = z.object({
  segments: z.array(segmentSchema),
  words: z.unknown().optional(),
  duration: z.number().finite().positive().optional(),
  language: z.string().trim().min(1).optional(),
});
const wordsSchema = z.array(wordSchema).max(2_000_000);

interface ParsedWav {
  header: Buffer;
  data: Buffer;
  blockAlign: number;
}

function invalidWav(): never {
  throw new AppError({
    code: "AI_MEDIA_INVALID",
    retryable: false,
    publicMessage: "Audio WAV container is malformed or unsupported",
  });
}

function parsePcmWav(bytes: Buffer): ParsedWav | undefined {
  if (
    bytes.length < 12 ||
    bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
    bytes.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    return undefined;
  }
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) invalidWav();
  let offset = 12;
  let fmt: Buffer | undefined;
  let data: Buffer | undefined;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) invalidWav();
    const id = bytes.subarray(offset, offset + 4).toString("ascii");
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.length) invalidWav();
    if (id === "fmt ") fmt = bytes.subarray(start, end);
    if (id === "data") {
      if (data) invalidWav();
      data = bytes.subarray(start, end);
    }
    offset = end + (size % 2);
  }
  if (offset !== bytes.length || !fmt || fmt.length < 16 || !data) invalidWav();
  const format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const byteRate = fmt.readUInt32LE(8);
  const blockAlign = fmt.readUInt16LE(12);
  const bits = fmt.readUInt16LE(14);
  const expectedAlign = (channels * bits) / 8;
  if (
    format !== 1 ||
    channels < 1 ||
    sampleRate < 1 ||
    bits < 8 ||
    bits % 8 !== 0 ||
    !Number.isInteger(expectedAlign) ||
    blockAlign !== expectedAlign ||
    byteRate !== sampleRate * blockAlign ||
    data.length === 0 ||
    data.length % blockAlign !== 0
  ) {
    invalidWav();
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  fmt.copy(header, 20, 0, 16);
  header.write("data", 36);
  return { header, data, blockAlign };
}

function boundedAudioChunks(bytes: Buffer, maxBytes: number): Buffer[] {
  const wav = parsePcmWav(bytes);
  if (!wav) {
    if (bytes.length <= maxBytes) return [bytes];
    throw new AppError({
      code: "AI_MEDIA_NORMALIZATION_REQUIRED",
      retryable: false,
      publicMessage: "Oversized audio must be normalized to PCM WAV before transcription",
    });
  }
  if (maxBytes < 44 + wav.blockAlign) {
    throw new AppError({
      code: "AI_MEDIA_NORMALIZATION_REQUIRED",
      retryable: false,
      publicMessage: "Configured audio chunk size is too small for PCM WAV",
    });
  }
  const payloadBytes = Math.floor((maxBytes - 44) / wav.blockAlign) * wav.blockAlign;
  const result: Buffer[] = [];
  for (let start = 0; start < wav.data.length; start += payloadBytes) {
    const payload = wav.data.subarray(start, Math.min(start + payloadBytes, wav.data.length));
    const header = Buffer.from(wav.header);
    header.writeUInt32LE(36 + payload.length, 4);
    header.writeUInt32LE(payload.length, 40);
    result.push(Buffer.concat([header, payload]));
  }
  return result.length ? result : [Buffer.concat([wav.header, wav.data])];
}

function anonymousSpeaker(
  value: string | undefined,
  speakers: Map<string, string>,
): string | undefined {
  if (!value) return undefined;
  let anonymous = speakers.get(value);
  if (!anonymous) {
    anonymous = `SPEAKER_${String(speakers.size + 1).padStart(2, "0")}`;
    speakers.set(value, anonymous);
  }
  return anonymous;
}

function attachWords(
  segments: TranscriptSegment[],
  rawWords: unknown,
  offsetMs: number,
  speakers: Map<string, string>,
): void {
  const parsed = wordsSchema.safeParse(rawWords);
  if (!parsed.success) return;

  for (const word of parsed.data) {
    const normalized: TranscriptWord = {
      startMs: offsetMs + Math.round(word.start * 1000),
      endMs: offsetMs + Math.round(word.end * 1000),
      text: word.word,
      ...(word.probability !== undefined ? { confidence: word.probability } : {}),
      ...(word.speaker
        ? { speaker: anonymousSpeaker(word.speaker, speakers) }
        : {}),
    };
    let best: TranscriptSegment | undefined;
    let bestOverlap = -1;
    for (const segment of segments) {
      const overlap = Math.max(
        0,
        Math.min(segment.endMs, normalized.endMs) -
          Math.max(segment.startMs, normalized.startMs),
      );
      const pointInside =
        normalized.startMs === normalized.endMs &&
        normalized.startMs >= segment.startMs &&
        normalized.startMs <= segment.endMs;
      if ((overlap > 0 || pointInside) && overlap > bestOverlap) {
        best = segment;
        bestOverlap = overlap;
      }
    }
    if (!best) continue;
    (best.words ??= []).push(normalized);
    best.alignment = "native";
  }
}

export function createTranscriptionProvider(
  options: TranscriptionOptions,
): TranscriptionProvider {
  const maxBytes = Math.max(1, options.maxChunkBytes ?? 24 * 1024 * 1024);
  let wordTimestampsSupported = options.wordTimestamps ?? true;

  return {
    async transcribe({ mediaPath, signal }) {
      assertNotAborted(signal);
      const bytes = await readFile(mediaPath);
      const output: TranscriptSegment[] = [];
      const speakers = new Map<string, string>();
      let offsetMs = 0;
      const chunks = boundedAudioChunks(bytes, maxBytes);

      for (let index = 0; index < chunks.length; index += 1) {
        assertNotAborted(signal);
        const chunk = chunks[index]!;
        const file = new File(
          [Uint8Array.from(chunk)],
          `${path.basename(mediaPath, path.extname(mediaPath))}-${index}${path.extname(mediaPath) || ".wav"}`,
        );
        const request = (includeWords: boolean) =>
          withProviderRetry(
            () =>
              options.client.audio.transcriptions.create(
                {
                  model: options.model,
                  file,
                  response_format: "verbose_json",
                  timestamp_granularities: includeWords ? ["segment", "word"] : ["segment"],
                },
                { signal, timeout: options.timeoutMs ?? 120_000 },
              ),
            { maxAttempts: options.maxAttempts, signal },
          );

        let raw: unknown;
        try {
          raw = await request(wordTimestampsSupported);
        } catch (cause) {
          if (
            wordTimestampsSupported &&
            cause instanceof AppError &&
            cause.code === "AI_MODALITY_UNSUPPORTED"
          ) {
            wordTimestampsSupported = false;
            raw = await request(false);
          } else {
            throw cause;
          }
        }

        const parsed = responseSchema.safeParse(raw);
        if (!parsed.success) {
          throw new AppError({
            code: "AI_RESPONSE_INVALID",
            retryable: false,
            publicMessage: "AI transcription response was invalid",
          });
        }
        const chunkSegments = parsed.data.segments.map<TranscriptSegment>((segment) => ({
          startMs: offsetMs + Math.round(segment.start * 1000),
          endMs: offsetMs + Math.round(segment.end * 1000),
          text: segment.text,
          alignment: "unavailable",
          ...(segment.speaker
            ? { speaker: anonymousSpeaker(segment.speaker, speakers) }
            : {}),
          ...(segment.confidence !== undefined ? { confidence: segment.confidence } : {}),
          ...(parsed.data.language ? { language: parsed.data.language } : {}),
        }));
        if (wordTimestampsSupported && parsed.data.words !== undefined) {
          attachWords(chunkSegments, parsed.data.words, offsetMs, speakers);
        }
        output.push(...chunkSegments);
        const seconds =
          parsed.data.duration ??
          Math.max(0, ...parsed.data.segments.map((segment) => segment.end));
        offsetMs += Math.round(seconds * 1000);
      }
      return output;
    },
  };
}

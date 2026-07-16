import type { TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";

function failure(code: string, message: string): AppError { return new AppError({ code, retryable: false, publicMessage: message }); }
function milliseconds(value: string): number {
  const match = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(value.trim());
  if (!match) throw failure("SUBTITLE_INVALID", "Timed subtitles were invalid");
  const hours = Number(match[1] ?? 0); const minutes = Number(match[2]); const seconds = Number(match[3]); const millis = Number(match[4]);
  if (minutes > 59 || seconds > 59) throw failure("SUBTITLE_INVALID", "Timed subtitles were invalid");
  return ((hours * 60 + minutes) * 60 + seconds) * 1_000 + millis;
}
function plainText(value: string): string { return value.replace(/<[^>]{0,1024}>/g, "").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/\s+/g, " ").trim(); }

export function parseTimedSubtitles(value: string, _format: "vtt" | "srt", options: { maxBytes?: number; maxCues?: number } = {}): TranscriptSegment[] {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024; const maxCues = options.maxCues ?? 100_000;
  if (Buffer.byteLength(value, "utf8") > maxBytes) throw failure("SUBTITLE_TOO_LARGE", "Timed subtitles exceeded their safety limit");
  const lines = value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n"); const result: TranscriptSegment[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const timing = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines[index]!.trim()); if (!timing) continue;
    const startMs = milliseconds(timing[1]!); const endMs = milliseconds(timing[2]!); if (endMs <= startMs) throw failure("SUBTITLE_INVALID", "Timed subtitles were invalid");
    const text: string[] = []; while (++index < lines.length && lines[index]!.trim() !== "") text.push(lines[index]!);
    const normalized = plainText(text.join(" ")); if (!normalized) continue; result.push({ startMs, endMs, text: normalized }); if (result.length > maxCues) throw failure("SUBTITLE_TOO_LARGE", "Timed subtitles exceeded their safety limit");
  }
  if (!result.length && value.trim()) throw failure("SUBTITLE_INVALID", "Timed subtitles were invalid");
  return result.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

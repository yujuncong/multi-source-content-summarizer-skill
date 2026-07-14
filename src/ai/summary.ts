import { z } from "zod";
import type { FrameEvidence, SummaryProvider, SummaryResult, TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertNotAborted, withProviderRetry } from "./openai-client.js";
import { quoteSourceData, SUMMARY_INSTRUCTIONS } from "./prompts.js";

interface ResponsesClient { responses: { create(body: Record<string, unknown>, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown> } }
export interface SummaryOptions { client: ResponsesClient; model: string; transcriptChunkSize?: number; timeoutMs?: number; maxAttempts?: number }
const evidenceSchema = z.object({ timestampMs: z.number().int().nonnegative().optional(), framePath: z.string().min(1).optional(), sourceQuote: z.string().min(1).optional() }).strict().refine((v) => v.timestampMs !== undefined || v.framePath !== undefined || v.sourceQuote !== undefined);
const cardSchema = z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), title: z.string().min(1), summary: z.string().min(1), body: z.string().min(1), links: z.array(z.string()), provenance: z.enum(["extracted", "inferred", "ambiguous"]), evidence: z.array(evidenceSchema).min(1) }).strict();
const summarySchema = z.object({ abstract: z.string().min(1), sections: z.array(z.object({ title: z.string().min(1), body: z.string().min(1), evidence: z.array(evidenceSchema).min(1) }).strict()), cards: z.array(cardSchema) }).strict();
const evidenceJsonSchema = { type: "object", additionalProperties: false, properties: { timestampMs: { type: "integer" }, framePath: { type: "string" }, sourceQuote: { type: "string" } } };
const jsonSchema = { type: "object", additionalProperties: false, required: ["abstract", "sections", "cards"], properties: { abstract: { type: "string" }, sections: { type: "array", items: { type: "object", additionalProperties: false, required: ["title", "body", "evidence"], properties: { title: { type: "string" }, body: { type: "string" }, evidence: { type: "array", items: evidenceJsonSchema } } } }, cards: { type: "array", items: { type: "object", additionalProperties: false, required: ["slug", "title", "summary", "body", "links", "provenance", "evidence"], properties: { slug: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, body: { type: "string" }, links: { type: "array", items: { type: "string" } }, provenance: { enum: ["extracted", "inferred", "ambiguous"] }, evidence: { type: "array", items: evidenceJsonSchema } } } } } };

function chunks<T>(items: T[], size: number): T[][] { const result: T[][] = []; for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size)); return result.length ? result : [[]]; }
function outputText(raw: unknown): string | undefined { return raw && typeof raw === "object" && typeof Reflect.get(raw, "output_text") === "string" ? Reflect.get(raw, "output_text") as string : undefined; }
type GroundedSummary = z.infer<typeof summarySchema>;
function parseSummary(raw: unknown): GroundedSummary { try { const parsed = summarySchema.safeParse(JSON.parse(outputText(raw) ?? "")); if (parsed.success) return parsed.data; } catch { /* normalized below */ } throw new AppError({ code: "AI_RESPONSE_INVALID", retryable: false, publicMessage: "AI summary response was invalid" }); }

function validateEvidence(result: GroundedSummary, transcript: TranscriptSegment[], frames: FrameEvidence[]): void {
  const paths = new Set(frames.map((frame) => frame.path));
  const validTimestamp = (value: number) => frames.some((frame) => frame.timestampMs === value) || transcript.some((segment) => value >= segment.startMs && value <= segment.endMs);
  for (const section of result.sections) for (const evidence of section.evidence) {
    if ((evidence.timestampMs !== undefined && !validTimestamp(evidence.timestampMs)) || (evidence.framePath !== undefined && !paths.has(evidence.framePath))) {
      throw new AppError({ code: "AI_EVIDENCE_INVALID", retryable: false, publicMessage: "AI summary referenced evidence that was not supplied" });
    }
  }
  for (const card of result.cards) for (const evidence of card.evidence) {
    if ((evidence.timestampMs !== undefined && !validTimestamp(evidence.timestampMs)) || (evidence.framePath !== undefined && !paths.has(evidence.framePath))) {
      throw new AppError({ code: "AI_EVIDENCE_INVALID", retryable: false, publicMessage: "AI knowledge card referenced evidence that was not supplied" });
    }
  }
}

export function createSummaryProvider(options: SummaryOptions): SummaryProvider {
  const chunkSize = Math.max(1, options.transcriptChunkSize ?? 200);
  const request = async (payload: unknown, signal: AbortSignal): Promise<GroundedSummary> => {
    assertNotAborted(signal);
    const raw = await withProviderRetry(() => options.client.responses.create({ model: options.model, instructions: SUMMARY_INSTRUCTIONS, input: [{ role: "user", content: [{ type: "input_text", text: quoteSourceData(payload) }] }], text: { format: { type: "json_schema", name: "content_summary", strict: true, schema: jsonSchema } } }, { signal, timeout: options.timeoutMs ?? 120_000 }), { maxAttempts: options.maxAttempts, signal });
    return parseSummary(raw);
  };
  return { async summarize(input) {
    assertNotAborted(input.signal);
    const transcriptChunks = chunks(input.transcript, chunkSize);
    let result: GroundedSummary;
    if (transcriptChunks.length === 1) result = await request({ source: input.source, transcript: input.transcript, frames: input.frames, sourceText: input.sourceText }, input.signal);
    else {
      const partials = [];
      for (const transcript of transcriptChunks) partials.push(await request({ phase: "timestamped_chunk", source: input.source, transcript, frames: input.frames.filter((frame) => transcript.some((segment) => frame.timestampMs >= segment.startMs && frame.timestampMs <= segment.endMs)), sourceText: input.sourceText }, input.signal));
      result = await request({ phase: "merge_complete_note_and_cards", source: input.source, partials, allowedTranscript: input.transcript, allowedFrames: input.frames }, input.signal);
    }
    validateEvidence(result, input.transcript, input.frames);
    return result as SummaryResult;
  } };
}

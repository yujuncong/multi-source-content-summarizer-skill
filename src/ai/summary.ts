import { z } from "zod";
import type { EvidenceReference, FrameEvidence, SummaryProvider, SummaryResult, TranscriptSegment } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertNotAborted, withProviderRetry } from "./openai-client.js";
import { quoteSourceData, SUMMARY_INSTRUCTIONS } from "./prompts.js";

interface ResponsesClient { responses: { create(body: Record<string, unknown>, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown> } }
export interface SummaryOptions { client: ResponsesClient; model: string; transcriptChunkSize?: number; maxInputChars?: number; timeoutMs?: number; maxAttempts?: number }

const rawEvidenceSchema = z.object({ timestampMs: z.number().int().nonnegative().nullable(), framePath: z.string().min(1).nullable(), sourceQuote: z.string().min(1).nullable() }).strict().refine((v) => v.timestampMs !== null || v.framePath !== null || v.sourceQuote !== null);
const rawCardSchema = z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), title: z.string().min(1), summary: z.string().min(1), body: z.string().min(1), links: z.array(z.string()), provenance: z.enum(["extracted", "inferred", "ambiguous"]), evidence: z.array(rawEvidenceSchema).min(1) }).strict();
const rawSummarySchema = z.object({ abstract: z.string().min(1), abstractEvidence: z.array(rawEvidenceSchema).min(1), sections: z.array(z.object({ title: z.string().min(1), body: z.string().min(1), evidence: z.array(rawEvidenceSchema).min(1) }).strict()), cards: z.array(rawCardSchema) }).strict();
type RawSummary = z.infer<typeof rawSummarySchema>;

const evidenceJsonSchema = { type: "object", additionalProperties: false, required: ["timestampMs", "framePath", "sourceQuote"], properties: { timestampMs: { type: ["integer", "null"] }, framePath: { type: ["string", "null"], minLength: 1 }, sourceQuote: { type: ["string", "null"], minLength: 1 } }, anyOf: [{ properties: { timestampMs: { type: "integer" } } }, { properties: { framePath: { type: "string", minLength: 1 } } }, { properties: { sourceQuote: { type: "string", minLength: 1 } } }] };
const nonEmptyString = { type: "string", minLength: 1 } as const;
const jsonSchema = { type: "object", additionalProperties: false, required: ["abstract", "abstractEvidence", "sections", "cards"], properties: { abstract: nonEmptyString, abstractEvidence: { type: "array", minItems: 1, items: evidenceJsonSchema }, sections: { type: "array", items: { type: "object", additionalProperties: false, required: ["title", "body", "evidence"], properties: { title: nonEmptyString, body: nonEmptyString, evidence: { type: "array", minItems: 1, items: evidenceJsonSchema } } } }, cards: { type: "array", items: { type: "object", additionalProperties: false, required: ["slug", "title", "summary", "body", "links", "provenance", "evidence"], properties: { slug: { type: "string", minLength: 1, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }, title: nonEmptyString, summary: nonEmptyString, body: nonEmptyString, links: { type: "array", items: { type: "string" } }, provenance: { type: "string", enum: ["extracted", "inferred", "ambiguous"] }, evidence: { type: "array", minItems: 1, items: evidenceJsonSchema } } } } } } as const;

function outputText(raw: unknown): string | undefined { return raw && typeof raw === "object" && typeof Reflect.get(raw, "output_text") === "string" ? Reflect.get(raw, "output_text") as string : undefined; }
function parseSummary(raw: unknown): RawSummary { try { const parsed = rawSummarySchema.safeParse(JSON.parse(outputText(raw) ?? "")); if (parsed.success) return parsed.data; } catch { /* normalized below */ } throw new AppError({ code: "AI_RESPONSE_INVALID", retryable: false, publicMessage: "AI summary response was invalid" }); }
function cleanEvidence(value: z.infer<typeof rawEvidenceSchema>): EvidenceReference { return { ...(value.timestampMs !== null ? { timestampMs: value.timestampMs } : {}), ...(value.framePath !== null ? { framePath: value.framePath } : {}), ...(value.sourceQuote !== null ? { sourceQuote: value.sourceQuote } : {}) }; }
function cleanSummary(value: RawSummary): SummaryResult { return { abstract: value.abstract, abstractEvidence: value.abstractEvidence.map(cleanEvidence), sections: value.sections.map((section) => ({ ...section, evidence: section.evidence.map(cleanEvidence) })), cards: value.cards.map((card) => ({ ...card, evidence: card.evidence.map(cleanEvidence) })) }; }

function allEvidence(result: SummaryResult): EvidenceReference[] { return [...result.abstractEvidence, ...result.sections.flatMap((section) => section.evidence), ...result.cards.flatMap((card) => card.evidence)]; }
function validateEvidence(result: SummaryResult, transcript: TranscriptSegment[], frames: FrameEvidence[], sourceText?: string): void {
  const paths = new Set(frames.map((frame) => frame.path));
  for (const evidence of allEvidence(result)) {
    const segment = evidence.timestampMs === undefined ? undefined : transcript.find((item) => evidence.timestampMs! >= item.startMs && evidence.timestampMs! <= item.endMs);
    if (evidence.timestampMs !== undefined && !segment && !frames.some((frame) => frame.timestampMs === evidence.timestampMs)) throwEvidence();
    if (evidence.framePath !== undefined && !paths.has(evidence.framePath)) throwEvidence();
    if (evidence.sourceQuote !== undefined) {
      const haystacks = segment ? [segment.text, sourceText ?? ""] : [...transcript.map((item) => item.text), sourceText ?? ""];
      if (!haystacks.some((text) => text.includes(evidence.sourceQuote!))) throwEvidence();
    }
  }
}
function throwEvidence(): never { throw new AppError({ code: "AI_EVIDENCE_INVALID", retryable: false, publicMessage: "AI summary referenced evidence that was not supplied" }); }
function resolveFramePaths(result: SummaryResult, paths: ReadonlyMap<string, string>): SummaryResult {
  const evidence = (value: EvidenceReference): EvidenceReference => value.framePath === undefined ? value : { ...value, framePath: paths.get(value.framePath)! };
  return { ...result, abstractEvidence: result.abstractEvidence.map(evidence), sections: result.sections.map((section) => ({ ...section, evidence: section.evidence.map(evidence) })), cards: result.cards.map((card) => ({ ...card, evidence: card.evidence.map(evidence) })) };
}

function sourceIdentity(source: Parameters<SummaryProvider["summarize"]>[0]["source"]): object { return { kind: source.kind, contentId: source.contentId.slice(0, 128), title: source.title.slice(0, 128), ...(source.canonicalUrl ? { canonicalUrl: source.canonicalUrl.slice(0, 512) } : {}) }; }
function splitText(text: string, size: number): string[] { const result: string[] = []; for (let i = 0; i < text.length; i += size) result.push(text.slice(i, i + size)); return result; }
function transcriptUnits(transcript: TranscriptSegment[], maxChars: number, maxSegments: number): TranscriptSegment[][] {
  const units: TranscriptSegment[][] = []; let current: TranscriptSegment[] = [];
  const pieces = transcript.flatMap((segment) => splitText(segment.text, Math.max(50, Math.floor(maxChars / 2))).map((text) => ({ ...segment, text })));
  for (const segment of pieces) { const candidate = [...current, segment]; if (current.length && (candidate.length > maxSegments || JSON.stringify(candidate).length > maxChars)) { units.push(current); current = [segment]; } else current = candidate; }
  if (current.length) units.push(current); return units;
}
function groupsByBudget<T>(items: T[], budget: number): T[][] { const groups: T[][] = []; let current: T[] = []; for (const item of items) { const next = [...current, item]; if (current.length && JSON.stringify(next).length > budget) { groups.push(current); current = [item]; } else current = next; } if (current.length) groups.push(current); return groups; }

export function createSummaryProvider(options: SummaryOptions): SummaryProvider {
  const maxChars = Math.max(500, options.maxInputChars ?? 12_000); const transcriptMax = Math.max(1, options.transcriptChunkSize ?? 200); const contentBudget = maxChars;
  const request = async (payload: unknown, signal: AbortSignal): Promise<SummaryResult> => {
    assertNotAborted(signal); const quoted = quoteSourceData(payload);
    if (quoted.length > maxChars + 200) throw new AppError({ code: "AI_INPUT_TOO_LARGE", retryable: false, publicMessage: "AI summary input chunk exceeded its configured budget" });
    const raw = await withProviderRetry(() => options.client.responses.create({ model: options.model, instructions: SUMMARY_INSTRUCTIONS, input: [{ role: "user", content: [{ type: "input_text", text: quoted }] }], text: { format: { type: "json_schema", name: "content_summary", strict: true, schema: jsonSchema } } }, { signal, timeout: options.timeoutMs ?? 120_000 }), { maxAttempts: options.maxAttempts, signal });
    return cleanSummary(parseSummary(raw));
  };
  return { async summarize(input) {
    const identity = sourceIdentity(input.source); const partials: SummaryResult[] = [];
    for (const transcript of transcriptUnits(input.transcript, contentBudget, transcriptMax)) partials.push(await request({ phase: "timestamped_chunk", source: identity, transcript }, input.signal));
    const frameIds = new Map<string, string>(); const safeFrameEvidence: FrameEvidence[] = [];
    const safeFrames = input.frames.map((frame, index) => { const framePath = `frame-${String(index + 1).padStart(4, "0")}`; frameIds.set(framePath, frame.path); safeFrameEvidence.push({ ...frame, path: framePath }); return { timestampMs: frame.timestampMs, framePath, ocrText: frame.ocrText.slice(0, 100), reason: frame.reason.slice(0, 5).map((reason) => reason.slice(0, 60)) }; });
    for (const frames of groupsByBudget(safeFrames, contentBudget)) partials.push(await request({ phase: "frame_evidence_chunk", source: identity, frames }, input.signal));
    for (const sourceText of splitText(input.sourceText ?? "", contentBudget)) partials.push(await request({ phase: "source_text_chunk", source: identity, sourceText }, input.signal));
    if (!partials.length) partials.push(await request({ phase: "empty_source", source: identity, ...(input.instructions ? { requestedFocus: input.instructions } : {}) }, input.signal));
    let level = partials;
    while (true) {
      const groups = groupsByBudget(level, contentBudget);
      if (groups.length === 1) { const result = await request({ phase: "merge_complete_note_and_cards", source: identity, partials: groups[0], ...(input.instructions ? { requestedFocus: input.instructions } : {}) }, input.signal); validateEvidence(result, input.transcript, safeFrameEvidence, input.sourceText); return resolveFramePaths(result, frameIds); }
      const next: SummaryResult[] = [];
      for (const group of groups) next.push(await request({ phase: "merge_partial_summaries", source: identity, partials: group }, input.signal));
      if (next.length >= level.length) throw new AppError({ code: "AI_OUTPUT_TOO_LARGE", retryable: false, publicMessage: "AI partial summaries exceeded the merge budget" });
      level = next;
    }
  } };
}

import { z } from "zod";

import type {
  EvidenceBundle,
  EvidenceItem,
  EvidenceReference,
  FrameEvidence,
  SummaryProvider,
  SummaryResult,
  TranscriptSegment,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { assertNotAborted, withProviderRetry } from "./openai-client.js";
import { quoteSourceData, SUMMARY_INSTRUCTIONS } from "./prompts.js";

interface ResponsesClient {
  responses: {
    create(
      body: Record<string, unknown>,
      options?: { signal?: AbortSignal; timeout?: number },
    ): Promise<unknown>;
  };
}

export interface SummaryOptions {
  client: ResponsesClient;
  model: string;
  transcriptChunkSize?: number;
  maxInputChars?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}

const legacyEvidenceSchema = z
  .object({
    timestampMs: z.number().int().nonnegative().nullable(),
    framePath: z.string().min(1).nullable(),
    sourceQuote: z.string().min(1).nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.timestampMs !== null || value.framePath !== null || value.sourceQuote !== null,
  );
const idEvidenceSchema = z
  .object({ evidenceId: z.string().regex(/^ev_[a-f0-9]{32}$/) })
  .passthrough();

function cardSchema<T extends z.ZodTypeAny>(evidence: T) {
  return z
    .object({
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      title: z.string().min(1),
      summary: z.string().min(1),
      body: z.string().min(1),
      links: z.array(z.string()),
      provenance: z.enum(["extracted", "inferred", "ambiguous"]),
      evidence: z.array(evidence).min(1),
    })
    .strict();
}

function summarySchema<T extends z.ZodTypeAny>(evidence: T) {
  return z
    .object({
      abstract: z.string().min(1),
      abstractEvidence: z.array(evidence).min(1),
      sections: z.array(
        z
          .object({
            title: z.string().min(1),
            body: z.string().min(1),
            evidence: z.array(evidence).min(1),
          })
          .strict(),
      ),
      cards: z.array(cardSchema(evidence)),
    })
    .strict();
}

const legacySummarySchema = summarySchema(legacyEvidenceSchema);
const evidenceSummarySchema = summarySchema(idEvidenceSchema);
type LegacySummary = z.infer<typeof legacySummarySchema>;
type EvidenceSummary = z.infer<typeof evidenceSummarySchema>;

const legacyEvidenceJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["timestampMs", "framePath", "sourceQuote"],
  properties: {
    timestampMs: { type: ["integer", "null"] },
    framePath: { type: ["string", "null"], minLength: 1 },
    sourceQuote: { type: ["string", "null"], minLength: 1 },
  },
  anyOf: [
    { properties: { timestampMs: { type: "integer" } } },
    { properties: { framePath: { type: "string", minLength: 1 } } },
    { properties: { sourceQuote: { type: "string", minLength: 1 } } },
  ],
} as const;
const idEvidenceJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["evidenceId"],
  properties: {
    evidenceId: { type: "string", pattern: "^ev_[a-f0-9]{32}$" },
  },
} as const;
const nonEmptyString = { type: "string", minLength: 1 } as const;

function makeJsonSchema(evidence: object) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["abstract", "abstractEvidence", "sections", "cards"],
    properties: {
      abstract: nonEmptyString,
      abstractEvidence: { type: "array", minItems: 1, items: evidence },
      sections: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "body", "evidence"],
          properties: {
            title: nonEmptyString,
            body: nonEmptyString,
            evidence: { type: "array", minItems: 1, items: evidence },
          },
        },
      },
      cards: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "slug",
            "title",
            "summary",
            "body",
            "links",
            "provenance",
            "evidence",
          ],
          properties: {
            slug: {
              type: "string",
              minLength: 1,
              pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
            },
            title: nonEmptyString,
            summary: nonEmptyString,
            body: nonEmptyString,
            links: { type: "array", items: { type: "string" } },
            provenance: {
              type: "string",
              enum: ["extracted", "inferred", "ambiguous"],
            },
            evidence: { type: "array", minItems: 1, items: evidence },
          },
        },
      },
    },
  } as const;
}

const legacyJsonSchema = makeJsonSchema(legacyEvidenceJsonSchema);
const evidenceJsonSchema = makeJsonSchema(idEvidenceJsonSchema);

function outputText(raw: unknown): string | undefined {
  return raw && typeof raw === "object" && typeof Reflect.get(raw, "output_text") === "string"
    ? (Reflect.get(raw, "output_text") as string)
    : undefined;
}

function parseJson(raw: unknown): unknown {
  try {
    return JSON.parse(outputText(raw) ?? "");
  } catch {
    throw new AppError({
      code: "AI_RESPONSE_INVALID",
      retryable: false,
      publicMessage: "AI summary response was invalid",
    });
  }
}

function parseLegacySummary(raw: unknown): LegacySummary {
  const parsed = legacySummarySchema.safeParse(parseJson(raw));
  if (parsed.success) return parsed.data;
  throw new AppError({
    code: "AI_RESPONSE_INVALID",
    retryable: false,
    publicMessage: "AI summary response was invalid",
  });
}

function parseEvidenceSummary(raw: unknown): EvidenceSummary {
  const parsed = evidenceSummarySchema.safeParse(parseJson(raw));
  if (parsed.success) return parsed.data;
  throw new AppError({
    code: "AI_RESPONSE_INVALID",
    retryable: false,
    publicMessage: "AI summary response was invalid",
  });
}

function cleanLegacyEvidence(value: z.infer<typeof legacyEvidenceSchema>): EvidenceReference {
  return {
    ...(value.timestampMs !== null ? { timestampMs: value.timestampMs } : {}),
    ...(value.framePath !== null ? { framePath: value.framePath } : {}),
    ...(value.sourceQuote !== null ? { sourceQuote: value.sourceQuote } : {}),
  };
}

function cleanLegacySummary(value: LegacySummary): SummaryResult {
  return {
    abstract: value.abstract,
    abstractEvidence: value.abstractEvidence.map(cleanLegacyEvidence),
    sections: value.sections.map((section) => ({
      ...section,
      evidence: section.evidence.map(cleanLegacyEvidence),
    })),
    cards: value.cards.map((card) => ({
      ...card,
      evidence: card.evidence.map(cleanLegacyEvidence),
    })),
  };
}

function allEvidence(result: SummaryResult): EvidenceReference[] {
  return [
    ...result.abstractEvidence,
    ...result.sections.flatMap((section) => section.evidence),
    ...result.cards.flatMap((card) => card.evidence),
  ];
}

function validateLegacyEvidence(
  result: SummaryResult,
  transcript: TranscriptSegment[],
  frames: FrameEvidence[],
  sourceText?: string,
): void {
  const paths = new Set(frames.map((frame) => frame.path));
  for (const evidence of allEvidence(result)) {
    const segment =
      evidence.timestampMs === undefined
        ? undefined
        : transcript.find(
            (item) =>
              evidence.timestampMs! >= item.startMs && evidence.timestampMs! <= item.endMs,
          );
    if (
      evidence.timestampMs !== undefined &&
      !segment &&
      !frames.some((frame) => frame.timestampMs === evidence.timestampMs)
    ) {
      throwEvidence();
    }
    if (evidence.framePath !== undefined && !paths.has(evidence.framePath)) throwEvidence();
    if (evidence.sourceQuote !== undefined) {
      const haystacks = segment
        ? [segment.text, sourceText ?? ""]
        : [...transcript.map((item) => item.text), sourceText ?? ""];
      if (!haystacks.some((text) => text.includes(evidence.sourceQuote!))) throwEvidence();
    }
  }
}

function throwEvidence(): never {
  throw new AppError({
    code: "AI_EVIDENCE_INVALID",
    retryable: false,
    publicMessage: "AI summary referenced evidence that was not supplied",
  });
}

function resolveFramePaths(
  result: SummaryResult,
  paths: ReadonlyMap<string, string>,
): SummaryResult {
  const evidence = (value: EvidenceReference): EvidenceReference =>
    value.framePath === undefined
      ? value
      : { ...value, framePath: paths.get(value.framePath)! };
  return {
    ...result,
    abstractEvidence: result.abstractEvidence.map(evidence),
    sections: result.sections.map((section) => ({
      ...section,
      evidence: section.evidence.map(evidence),
    })),
    cards: result.cards.map((card) => ({
      ...card,
      evidence: card.evidence.map(evidence),
    })),
  };
}

function sourceIdentity(
  source: Parameters<SummaryProvider["summarize"]>[0]["source"],
): object {
  return {
    kind: source.kind,
    contentId: source.contentId.slice(0, 128),
    title: source.title.slice(0, 128),
    ...(source.canonicalUrl ? { canonicalUrl: source.canonicalUrl.slice(0, 512) } : {}),
  };
}

function splitText(text: string, size: number): string[] {
  const result: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    result.push(text.slice(index, index + size));
  }
  return result;
}

function transcriptUnits(
  transcript: TranscriptSegment[],
  maxChars: number,
  maxSegments: number,
): TranscriptSegment[][] {
  const units: TranscriptSegment[][] = [];
  let current: TranscriptSegment[] = [];
  const pieces = transcript.flatMap((segment) =>
    splitText(segment.text, Math.max(50, Math.floor(maxChars / 2))).map((text) => ({
      ...segment,
      text,
    })),
  );
  for (const segment of pieces) {
    const candidate = [...current, segment];
    if (
      current.length &&
      (candidate.length > maxSegments || JSON.stringify(candidate).length > maxChars)
    ) {
      units.push(current);
      current = [segment];
    } else {
      current = candidate;
    }
  }
  if (current.length) units.push(current);
  return units;
}

function groupsByBudget<T>(items: T[], budget: number): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    const next = [...current, item];
    if (current.length && JSON.stringify(next).length > budget) {
      groups.push(current);
      current = [item];
    } else {
      current = next;
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

function safeLocator(item: EvidenceItem): object {
  const locator = item.locator;
  if (locator.type === "media") {
    return {
      type: locator.type,
      startMs: locator.startMs,
      ...(locator.endMs !== undefined ? { endMs: locator.endMs } : {}),
      ...(locator.speaker ? { speaker: locator.speaker.slice(0, 96) } : {}),
      ...(locator.frameId ? { frameId: locator.frameId.slice(0, 96) } : {}),
    };
  }
  if (locator.type === "document") {
    return {
      type: locator.type,
      ...(locator.pageNumber !== undefined ? { pageNumber: locator.pageNumber } : {}),
      blockId: locator.blockId.slice(0, 128),
      ...(locator.bbox ? { bbox: locator.bbox } : {}),
    };
  }
  if (locator.type === "web") {
    return {
      type: locator.type,
      canonicalUrl: locator.canonicalUrl.slice(0, 256),
      ...(locator.selector ? { selector: locator.selector.slice(0, 128) } : {}),
      quoteHash: locator.quoteHash.slice(0, 128),
    };
  }
  return {
    type: locator.type,
    contentId: locator.contentId.slice(0, 128),
    ...(locator.itemId ? { itemId: locator.itemId.slice(0, 128) } : {}),
  };
}

interface SafeEvidenceItem {
  id: string;
  kind: EvidenceItem["kind"];
  text?: string;
  locator: object;
  confidence?: number;
  provenance: EvidenceItem["provenance"];
}

function evidenceUnits(items: EvidenceItem[], maxChars: number): SafeEvidenceItem[] {
  const textSize = Math.max(40, Math.floor(maxChars / 3));
  return items.flatMap((item) => {
    const base = {
      id: item.id,
      kind: item.kind,
      locator: safeLocator(item),
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
      provenance: item.provenance,
    };
    const pieces = item.text ? splitText(item.text, textSize) : [];
    return pieces.length
      ? pieces.map((text) => ({ ...base, text }))
      : [base];
  });
}

function referenceGroups(summary: EvidenceSummary): Array<{
  references: Array<z.infer<typeof idEvidenceSchema>>;
  requireOriginal: boolean;
}> {
  return [
    { references: summary.abstractEvidence, requireOriginal: true },
    ...summary.sections.map((section) => ({
      references: section.evidence,
      requireOriginal: true,
    })),
    ...summary.cards.map((card) => ({
      references: card.evidence,
      requireOriginal: card.provenance === "extracted",
    })),
  ];
}

function validateEvidenceIds(summary: EvidenceSummary, bundle: EvidenceBundle): void {
  const supplied = new Map(bundle.items.map((item) => [item.id, item]));
  for (const group of referenceGroups(summary)) {
    const resolved = group.references.map((reference) => {
      if (Object.keys(reference).some((key) => key !== "evidenceId")) throwEvidence();
      const item = supplied.get(reference.evidenceId);
      if (!item) throwEvidence();
      return item;
    });
    if (
      group.requireOriginal &&
      resolved.length > 0 &&
      resolved.every((item) => item.provenance === "model-derived")
    ) {
      throwEvidence();
    }
  }
}

function trustedReference(item: EvidenceItem): EvidenceReference {
  const reference: EvidenceReference = { evidenceId: item.id };
  if (item.locator.type === "media") {
    reference.timestampMs = item.locator.startMs;
    if (item.locator.endMs !== undefined) reference.endTimestampMs = item.locator.endMs;
    if (item.locator.speaker) reference.speaker = item.locator.speaker;
  } else if (item.locator.type === "document") {
    if (item.locator.pageNumber !== undefined) reference.pageNumber = item.locator.pageNumber;
    reference.blockId = item.locator.blockId;
  }
  if (item.retainedAssetPath) reference.framePath = item.retainedAssetPath;
  if (item.text) reference.sourceQuote = item.text.slice(0, 500);
  return reference;
}

function resolveEvidenceSummary(
  summary: EvidenceSummary,
  bundle: EvidenceBundle,
): SummaryResult {
  validateEvidenceIds(summary, bundle);
  const supplied = new Map(bundle.items.map((item) => [item.id, item]));
  const resolve = (reference: z.infer<typeof idEvidenceSchema>) =>
    trustedReference(supplied.get(reference.evidenceId)!);
  return {
    abstract: summary.abstract,
    abstractEvidence: summary.abstractEvidence.map(resolve),
    sections: summary.sections.map((section) => ({
      title: section.title,
      body: section.body,
      evidence: section.evidence.map(resolve),
    })),
    cards: summary.cards.map((card) => ({
      slug: card.slug,
      title: card.title,
      summary: card.summary,
      body: card.body,
      links: card.links,
      provenance: card.provenance,
      evidence: card.evidence.map(resolve),
    })),
    processingNotes: bundle.degraded.map((item) => ({
      ...item,
      severity: "warning" as const,
    })),
  };
}

export function createSummaryProvider(options: SummaryOptions): SummaryProvider {
  const maxChars = Math.max(500, options.maxInputChars ?? 12_000);
  const transcriptMax = Math.max(1, options.transcriptChunkSize ?? 200);
  const contentBudget = maxChars;

  const requestRaw = async (
    payload: unknown,
    signal: AbortSignal,
    schema: object,
  ): Promise<unknown> => {
    assertNotAborted(signal);
    const quoted = quoteSourceData(payload);
    if (quoted.length > maxChars + 200) {
      throw new AppError({
        code: "AI_INPUT_TOO_LARGE",
        retryable: false,
        publicMessage: "AI summary input chunk exceeded its configured budget",
      });
    }
    return withProviderRetry(
      () =>
        options.client.responses.create(
          {
            model: options.model,
            instructions: SUMMARY_INSTRUCTIONS,
            input: [
              {
                role: "user",
                content: [{ type: "input_text", text: quoted }],
              },
            ],
            text: {
              format: {
                type: "json_schema",
                name: "content_summary",
                strict: true,
                schema,
              },
            },
          },
          { signal, timeout: options.timeoutMs ?? 120_000 },
        ),
      { maxAttempts: options.maxAttempts, signal },
    );
  };

  const requestLegacy = async (payload: unknown, signal: AbortSignal): Promise<SummaryResult> =>
    cleanLegacySummary(parseLegacySummary(await requestRaw(payload, signal, legacyJsonSchema)));

  const requestEvidence = async (
    payload: unknown,
    signal: AbortSignal,
    bundle: EvidenceBundle,
  ): Promise<EvidenceSummary> => {
    const result = parseEvidenceSummary(await requestRaw(payload, signal, evidenceJsonSchema));
    validateEvidenceIds(result, bundle);
    return result;
  };

  async function summarizeLegacy(
    input: Parameters<SummaryProvider["summarize"]>[0],
  ): Promise<SummaryResult> {
    const identity = sourceIdentity(input.source);
    const partials: SummaryResult[] = [];
    for (const transcript of transcriptUnits(input.transcript, contentBudget, transcriptMax)) {
      partials.push(
        await requestLegacy(
          { phase: "timestamped_chunk", source: identity, transcript },
          input.signal,
        ),
      );
    }
    const frameIds = new Map<string, string>();
    const safeFrameEvidence: FrameEvidence[] = [];
    const safeFrames = input.frames.map((frame, index) => {
      const framePath = `frame-${String(index + 1).padStart(4, "0")}`;
      frameIds.set(framePath, frame.path);
      safeFrameEvidence.push({ ...frame, path: framePath });
      return {
        timestampMs: frame.timestampMs,
        framePath,
        ocrText: frame.ocrText.slice(0, 100),
        reason: frame.reason.slice(0, 5).map((reason) => reason.slice(0, 60)),
      };
    });
    for (const frames of groupsByBudget(safeFrames, contentBudget)) {
      partials.push(
        await requestLegacy(
          { phase: "frame_evidence_chunk", source: identity, frames },
          input.signal,
        ),
      );
    }
    for (const sourceText of splitText(input.sourceText ?? "", contentBudget)) {
      partials.push(
        await requestLegacy(
          { phase: "source_text_chunk", source: identity, sourceText },
          input.signal,
        ),
      );
    }
    if (!partials.length) {
      partials.push(
        await requestLegacy(
          {
            phase: "empty_source",
            source: identity,
            ...(input.instructions ? { requestedFocus: input.instructions } : {}),
          },
          input.signal,
        ),
      );
    }
    let level = partials;
    while (true) {
      const groups = groupsByBudget(level, contentBudget);
      if (groups.length === 1) {
        const result = await requestLegacy(
          {
            phase: "merge_complete_note_and_cards",
            source: identity,
            partials: groups[0],
            ...(input.instructions ? { requestedFocus: input.instructions } : {}),
          },
          input.signal,
        );
        validateLegacyEvidence(result, input.transcript, safeFrameEvidence, input.sourceText);
        return resolveFramePaths(result, frameIds);
      }
      const next: SummaryResult[] = [];
      for (const group of groups) {
        next.push(
          await requestLegacy(
            { phase: "merge_partial_summaries", source: identity, partials: group },
            input.signal,
          ),
        );
      }
      if (next.length >= level.length) {
        throw new AppError({
          code: "AI_OUTPUT_TOO_LARGE",
          retryable: false,
          publicMessage: "AI partial summaries exceeded the merge budget",
        });
      }
      level = next;
    }
  }

  async function summarizeEvidence(
    input: Parameters<SummaryProvider["summarize"]>[0] & { evidence: EvidenceBundle },
  ): Promise<SummaryResult> {
    const identity = sourceIdentity(input.source);
    const units = evidenceUnits(input.evidence.items, contentBudget);
    if (!units.length) throwEvidence();
    const partials: EvidenceSummary[] = [];
    for (const evidence of groupsByBudget(units, Math.max(100, contentBudget - 250))) {
      partials.push(
        await requestEvidence(
          { phase: "evidence_chunk", source: identity, evidence },
          input.signal,
          input.evidence,
        ),
      );
    }
    let level = partials;
    while (true) {
      const groups = groupsByBudget(level, contentBudget);
      if (groups.length === 1) {
        const result = await requestEvidence(
          {
            phase: "merge_complete_note_and_cards",
            source: identity,
            partials: groups[0],
            ...(input.instructions ? { requestedFocus: input.instructions } : {}),
          },
          input.signal,
          input.evidence,
        );
        return resolveEvidenceSummary(result, input.evidence);
      }
      const next: EvidenceSummary[] = [];
      for (const group of groups) {
        next.push(
          await requestEvidence(
            { phase: "merge_partial_summaries", source: identity, partials: group },
            input.signal,
            input.evidence,
          ),
        );
      }
      if (next.length >= level.length) {
        throw new AppError({
          code: "AI_OUTPUT_TOO_LARGE",
          retryable: false,
          publicMessage: "AI partial summaries exceeded the merge budget",
        });
      }
      level = next;
    }
  }

  return {
    async summarize(input) {
      return input.evidence
        ? summarizeEvidence({ ...input, evidence: input.evidence })
        : summarizeLegacy(input);
    },
  };
}

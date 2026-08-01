import { createHash } from "node:crypto";

import { z } from "zod";

import { assertNotAborted, withProviderRetry } from "../ai/openai-client.js";
import { quoteSourceData, SOURCE_DISTILLATION_INSTRUCTIONS, SOURCE_DISTILLATION_PROMPT_VERSION } from "../ai/prompts.js";
import type { CollectionRepository } from "./repository.js";
import type {
  CollectionEvidenceReference,
  DistilledClaim,
  SourceDistillation,
  SourceDistiller,
  SourceSnapshot,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";

interface ResponsesClient {
  responses: {
    create(body: Record<string, unknown>, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown>;
  };
}

export interface OpenAiSourceDistillerOptions {
  client: ResponsesClient;
  model: string;
  providerFingerprint: string;
  timeoutMs?: number;
  maxAttempts?: number;
}

const claimSchema = z.object({
  topic: z.string().trim().min(1).max(512),
  kind: z.enum(["fact", "recommendation", "procedure", "open-question"]),
  statement: z.string().trim().min(1).max(16_384),
  evidenceIds: z.array(z.string().regex(/^ev_[a-f0-9]{32}$/)).min(1).max(100),
}).strict();
const responseSchema = z.object({ claims: z.array(claimSchema).max(10_000) }).strict();

const responseJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "kind", "statement", "evidenceIds"],
        properties: {
          topic: { type: "string", minLength: 1 },
          kind: { type: "string", enum: ["fact", "recommendation", "procedure", "open-question"] },
          statement: { type: "string", minLength: 1 },
          evidenceIds: { type: "array", minItems: 1, items: { type: "string", pattern: "^ev_[a-f0-9]{32}$" } },
        },
      },
    },
  },
} as const;

export function normalizeDistillationInstructions(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized || "Distill the source into concise, evidence-grounded claims.";
}

export function computeDistillationCacheKey(input: {
  snapshotHash: string;
  instructions: string;
  providerFingerprint: string;
}): string {
  const normalized = {
    schema: SOURCE_DISTILLATION_PROMPT_VERSION,
    snapshotHash: input.snapshotHash,
    instructions: normalizeDistillationInstructions(input.instructions),
    providerFingerprint: input.providerFingerprint,
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
}

function outputText(value: unknown): string | undefined {
  return value && typeof value === "object" && typeof Reflect.get(value, "output_text") === "string"
    ? Reflect.get(value, "output_text") as string
    : undefined;
}

function parseResponse(value: unknown): z.infer<typeof responseSchema> {
  try {
    const parsed = responseSchema.safeParse(JSON.parse(outputText(value) ?? ""));
    if (parsed.success) return parsed.data;
  } catch {
    // Replaced by the safe public error below.
  }
  throw new AppError({ code: "AI_RESPONSE_INVALID", retryable: false, publicMessage: "AI distillation response was invalid" });
}

function snapshotEvidence(snapshot: SourceSnapshot): Array<Record<string, unknown>> {
  return snapshot.evidence.items.map((item) => ({
    id: item.id,
    kind: item.kind,
    ...(item.text !== undefined ? { text: item.text } : {}),
    locator: item.locator,
    ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
    provenance: item.provenance,
  }));
}

function evidenceReferences(snapshot: SourceSnapshot, ids: string[]): CollectionEvidenceReference[] {
  const known = new Map(snapshot.evidence.items.map((item) => [item.id, item]));
  const unique = [...new Set(ids)];
  const items = unique.map((id) => known.get(id));
  if (items.some((item) => item === undefined) || items.every((item) => item?.provenance === "model-derived")) {
    throw new AppError({ code: "AI_EVIDENCE_INVALID", retryable: false, publicMessage: "AI distillation referenced evidence that was not supplied" });
  }
  return unique.map((evidenceId) => ({ sourceJobId: snapshot.sourceJobId, snapshotHash: snapshot.hash, evidenceId }));
}

function claimId(input: z.infer<typeof claimSchema>, evidence: CollectionEvidenceReference[]): string {
  const value = JSON.stringify({ topic: input.topic, kind: input.kind, statement: input.statement, evidence: evidence.map((item) => item.evidenceId) });
  return `claim_${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

export class OpenAiSourceDistiller implements SourceDistiller {
  constructor(private readonly options: OpenAiSourceDistillerOptions) {}

  cacheKeyFor(snapshotHash: string, instructions: string): string {
    return computeDistillationCacheKey({ snapshotHash, instructions, providerFingerprint: this.options.providerFingerprint });
  }

  async distill(input: { snapshot: SourceSnapshot; instructions: string; signal: AbortSignal }): Promise<SourceDistillation> {
    assertNotAborted(input.signal);
    const instructions = normalizeDistillationInstructions(input.instructions);
    const cacheKey = this.cacheKeyFor(input.snapshot.hash, instructions);
    const raw = await withProviderRetry(
      () => this.options.client.responses.create({
        model: this.options.model,
        instructions: SOURCE_DISTILLATION_INSTRUCTIONS,
        input: [{ role: "user", content: [{ type: "input_text", text: quoteSourceData({
          requestedFocus: instructions,
          source: { kind: input.snapshot.source.kind, contentId: input.snapshot.source.contentId, title: input.snapshot.source.title },
          evidence: snapshotEvidence(input.snapshot),
        }) }] }],
        text: { format: { type: "json_schema", name: "source_distillation", strict: true, schema: responseJsonSchema } },
      }, { signal: input.signal, timeout: this.options.timeoutMs ?? 120_000 }),
      { maxAttempts: this.options.maxAttempts, signal: input.signal },
    );
    const response = parseResponse(raw);
    const claims: DistilledClaim[] = response.claims.map((claim) => {
      const evidence = evidenceReferences(input.snapshot, claim.evidenceIds);
      return { id: claimId(claim, evidence), topic: claim.topic, kind: claim.kind, statement: claim.statement, evidence };
    });
    return {
      cacheKey,
      sourceJobId: input.snapshot.sourceJobId,
      snapshotHash: input.snapshot.hash,
      claims,
      processingNotes: input.snapshot.processingNotes.map((note) => ({ ...note })),
    };
  }
}

export interface CacheKeySourceDistiller extends SourceDistiller {
  cacheKeyFor(snapshotHash: string, instructions: string): string;
}

export interface CachedSourceDistillerOptions {
  repository: Pick<CollectionRepository, "getDistillation" | "putDistillationOwned">;
  collectionId: string;
  claimToken: string;
  inner: CacheKeySourceDistiller;
}

export class CachedSourceDistiller implements SourceDistiller {
  constructor(private readonly options: CachedSourceDistillerOptions) {}

  async distill(input: { snapshot: SourceSnapshot; instructions: string; signal: AbortSignal }): Promise<SourceDistillation> {
    const cacheKey = this.options.inner.cacheKeyFor(input.snapshot.hash, input.instructions);
    const cached = this.options.repository.getDistillation(cacheKey);
    if (cached) return cached;
    const distilled = await this.options.inner.distill(input);
    if (distilled.cacheKey !== cacheKey || distilled.snapshotHash !== input.snapshot.hash || distilled.sourceJobId !== input.snapshot.sourceJobId) {
      throw new AppError({ code: "DISTILLATION_CACHE_CONFLICT", retryable: false, publicMessage: "Distillation output does not match its requested source snapshot" });
    }
    return this.options.repository.putDistillationOwned(this.options.collectionId, this.options.claimToken, distilled);
  }
}

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { CollectionState, JobState, SourceKind } from "../domain/contracts.js";
import type { CollectionService } from "../collections/service.js";
import { AppError } from "../domain/errors.js";
import type { JobService } from "../jobs/service.js";

const sourceKind = z.enum(["baidu", "bilibili", "x", "web", "local"]);
const jobState = z.enum(["queued", "acquiring", "transcribing", "analyzing", "summarizing", "publishing", "completed", "failed", "cancelled"]);
const collectionState = z.enum(["queued", "distilling", "synthesizing", "publishing", "completed", "failed", "cancelled"]);
const identifier = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`); return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Invalid calendar date");
const inspectSchema = z.object({ kind: sourceKind, source: z.string().min(1).max(8_192) }).strict();
const visualRetrievalSchema = z.object({
  mode: z.enum(["disabled", "auto", "required"]),
  query: z.string().trim().min(1).max(2_000).optional(),
}).strict();
const jobRequestSchema = z.object({
  summaryInstructions: z.string().trim().min(1).max(8_192),
  obsidian: z.object({ project: z.string().trim().min(1).max(256), tags: z.array(z.string().trim().min(1).max(64)).max(64).transform((tags) => [...new Set(tags)].sort()) }).strict(),
  screenshots: z.object({ policy: z.enum(["none", "key", "dense"]), maxCount: z.number().int().min(0).max(24) }).strict().superRefine((value, context) => { if ((value.policy === "none") !== (value.maxCount === 0)) context.addIssue({ code: "custom", message: "none requires zero screenshots; enabled policies require a positive maximum" }); }),
  visualRetrieval: visualRetrievalSchema.optional(),
  sourceVersionHint: z.string().trim().min(1).max(512).optional(),
}).strict().superRefine((value, context) => {
  if (value.visualRetrieval?.mode === "required" && value.screenshots.policy === "none") {
    context.addIssue({ code: "custom", path: ["visualRetrieval"], message: "required visual retrieval requires screenshots" });
  }
}).transform((request) => ({ ...request, summaryInstructions: request.summaryInstructions.replace(/\r\n/g, "\n"), obsidian: { project: request.obsidian.project, tags: request.obsidian.tags } }));
const createSchema = inspectSchema.extend({ request: jobRequestSchema }).strict();
const idSchema = z.object({ jobId: identifier }).strict();
const listSchema = z.object({ state: jobState.optional(), limit: z.number().int().min(1).max(50).default(20), cursor: z.string().regex(/^\d{1,7}$/).optional() }).strict();
const digestSchema = z.object({ date }).strict();
const collectionRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  summaryInstructions: z.string().trim().min(1).max(8_192),
  obsidian: z.object({ project: z.string().trim().min(1).max(256), tags: z.array(z.string().trim().min(1).max(64)).max(64).transform((tags) => [...new Set(tags)].sort()) }).strict(),
  missingSourcePolicy: z.enum(["fail-fast", "continue-with-missing"]).default("continue-with-missing"),
  candidateSkill: z.object({ slug: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(128) }).strict().optional(),
}).strict();
const collectionCreateSchema = z.object({ jobIds: z.array(identifier).min(1).max(50).refine((ids) => new Set(ids).size === ids.length, "jobIds must be unique"), request: collectionRequestSchema }).strict();
const collectionIdSchema = z.object({ collectionId: identifier }).strict();
const collectionListSchema = z.object({ state: collectionState.optional(), limit: z.number().int().min(1).max(50).default(20), cursor: z.string().regex(/^\d{1,7}$/).optional() }).strict();

export interface ContentToolDefinition {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  annotations: ToolAnnotations;
  handler(input: unknown, signal: AbortSignal): Promise<CallToolResult>;
}

function json(value: unknown, isError = false): CallToolResult { return { content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) }; }
async function safely(action: () => Promise<unknown>): Promise<CallToolResult> {
  try { return json({ ok: true, ...(await action() as Record<string, unknown>) }); }
  catch (error) {
    const safe = error instanceof AppError ? error : new AppError({ code: "INTERNAL_ERROR", retryable: false, publicMessage: "The operation failed" });
    return json({ ok: false, error: { code: safe.code, retryable: safe.retryable, message: safe.publicMessage } }, true);
  }
}
const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const externalRead: ToolAnnotations = { ...readOnly, openWorldHint: true };
const mutation: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function createContentToolDefinitions(service: JobService, collections?: CollectionService): ContentToolDefinition[] {
  const definitions: ContentToolDefinition[] = [
    { name: "content.inspect_source", description: "Inspect a supported source without enqueueing it.", schema: inspectSchema, annotations: externalRead,
      handler: (input, signal) => safely(async () => { const value = inspectSchema.parse(input); return { source: await service.inspect(value.kind as SourceKind, value.source, signal) }; }) },
    { name: "create_job", description: "Durably enqueue a source summarization job and return immediately.", schema: createSchema, annotations: { ...mutation, openWorldHint: true },
      handler: (input, signal) => safely(async () => { const value = createSchema.parse(input); return { job: await service.create(value.kind as SourceKind, value.source, value.request, signal) }; }) },
    { name: "get_job", description: "Get public status for one durable job.", schema: idSchema, annotations: readOnly,
      handler: (input) => safely(async () => { const value = idSchema.parse(input); return { job: service.get(value.jobId) }; }) },
    { name: "list_jobs", description: "List public job status with bounded cursor pagination.", schema: listSchema, annotations: readOnly,
      handler: (input) => safely(async () => { const value = listSchema.parse(input); const offset = value.cursor ? Number(value.cursor) : 0; return service.list({ ...(value.state ? { state: value.state as JobState } : {}), limit: value.limit, offset }); }) },
    { name: "retry_job", description: "Schedule an explicitly retryable failed job.", schema: idSchema, annotations: mutation,
      handler: (input) => safely(async () => { const value = idSchema.parse(input); return { job: service.retry(value.jobId) }; }) },
    { name: "cleanup_job", description: "Delete or defer deletion of registered temporary artifacts for one job.", schema: idSchema, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      handler: (input, signal) => safely(async () => { const value = idSchema.parse(input); return { cleanup: await service.cleanup(value.jobId, signal) }; }) },
    { name: "preview_digest", description: "Preview a daily digest when a digest provider is configured.", schema: digestSchema, annotations: readOnly,
      handler: (input, signal) => safely(async () => { const value = digestSchema.parse(input); return { digest: await service.previewDigest(value.date, signal) }; }) },
    { name: "send_digest", description: "Send one idempotent daily digest when notification delivery is configured.", schema: digestSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      handler: (input, signal) => safely(async () => { const value = digestSchema.parse(input); return { digest: await service.sendDigest(value.date, signal) }; }) },
  ];
  if (collections) definitions.push(
    { name: "create_collection", description: "Create a durable multi-source distillation from completed source jobs only.", schema: collectionCreateSchema, annotations: mutation,
      handler: (input) => safely(async () => { const value = collectionCreateSchema.parse(input); return { collection: collections.create(value.jobIds, value.request) }; }) },
    { name: "get_collection", description: "Get public status and source membership for one multi-source collection.", schema: collectionIdSchema, annotations: readOnly,
      handler: (input) => safely(async () => { const value = collectionIdSchema.parse(input); return { collection: collections.get(value.collectionId) }; }) },
    { name: "list_collections", description: "List multi-source collection status with bounded cursor pagination.", schema: collectionListSchema, annotations: readOnly,
      handler: (input) => safely(async () => { const value = collectionListSchema.parse(input); return collections.list({ ...(value.state ? { state: value.state as CollectionState } : {}), limit: value.limit, offset: value.cursor ? Number(value.cursor) : 0 }); }) },
  );
  return definitions;
}

export function registerContentTools(server: McpServer, service: JobService, collections?: CollectionService): void {
  for (const definition of createContentToolDefinitions(service, collections)) {
    server.registerTool(definition.name, { description: definition.description, inputSchema: definition.schema, annotations: definition.annotations },
      (input, extra) => definition.handler(input, extra.signal));
  }
}

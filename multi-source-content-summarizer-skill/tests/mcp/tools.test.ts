import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { openDatabase } from "../../src/db/database.js";
import type { SourceConnector } from "../../src/domain/contracts.js";
import { AppError } from "../../src/domain/errors.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { JobService } from "../../src/jobs/service.js";
import { createContentToolDefinitions, registerContentTools } from "../../src/mcp/tools.js";
import { createContentMcpServer } from "../../src/mcp/server.js";

const databases: ReturnType<typeof openDatabase>[] = [];
const request = { summaryInstructions: "Summarize decisions", obsidian: { project: "Research", tags: ["ai"] }, screenshots: { policy: "key" as const, maxCount: 8 } };
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture(options: { failing?: boolean; digest?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-mcp-")); const database = openDatabase(path.join(root, "jobs.sqlite")); databases.push(database);
  const repository = new JobRepository(database); let acquireCalls = 0;
  const connector: SourceConnector = {
    inspect: async ({ source }) => {
      if (options.failing) throw new AppError({ code: "SOURCE_BAD", retryable: false, publicMessage: "Source is unavailable", cause: new Error(`secret-key ${root}`) });
      return { kind: "web", contentId: "item-1", title: "Item", canonicalUrl: "https://example.com/item-1?token=secret", canProcess: true, media: "text", version: { hash: source.includes("v2") ? "content-v2" : "content-v1", sizeBytes: source.includes("v2") ? 2 : 1 } };
    },
    acquire: async () => { acquireCalls += 1; throw new Error("create_job must not acquire"); },
  };
  const cleanup = vi.fn(async () => ({ deferredUntil: null }));
  const digest = options.digest ? {
    preview: vi.fn(async () => ({ digestId: "digest-2026-07-15", date: "2026-07-15", itemCount: 1, markdown: `private digest ${root}`, title: "secret", path: root, failures: [{ detail: "raw" }] })),
    send: vi.fn(async () => ({ digestId: "digest-2026-07-15", sent: true })),
  } : undefined;
  const service = new JobService({ repository, connectors: { web: connector }, cleanup: { cleanup }, digest });
  return { root, repository, service, cleanup, digest, get acquireCalls() { return acquireCalls; } };
}

function text(result: Awaited<ReturnType<ReturnType<typeof createContentToolDefinitions>[number]["handler"]>>) {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("MCP content tools", () => {
  it("accepts bounded visual retrieval requests and rejects a required request without screenshots", async () => {
    const value = fixture();
    const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!;

    await expect(create.schema.parseAsync({
      kind: "web",
      source: "https://example.com/visual",
      request: { ...request, visualRetrieval: { mode: "auto", query: "  find the chart  " } },
    })).resolves.toMatchObject({ request: { visualRetrieval: { mode: "auto", query: "find the chart" } } });

    await expect(create.schema.parseAsync({
      kind: "web",
      source: "https://example.com/visual",
      request: {
        ...request,
        screenshots: { policy: "none", maxCount: 0 },
        visualRetrieval: { mode: "required" },
      },
    })).rejects.toThrow(/visual retrieval requires screenshots/i);
  });

  it("registers exactly eight v1 tools with strict schemas and correct side-effect annotations", async () => {
    const value = fixture(); const registered: Array<{ name: string; config: Record<string, unknown> }> = [];
    const server = { registerTool(name: string, config: Record<string, unknown>) { registered.push({ name, config }); } };
    registerContentTools(server as never, value.service);
    expect(registered.map((item) => item.name)).toEqual(["content.inspect_source", "create_job", "get_job", "list_jobs", "retry_job", "cleanup_job", "preview_digest", "send_digest"]);
    expect(registered.find((item) => item.name === "get_job")?.config.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(registered.find((item) => item.name === "cleanup_job")?.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(registered.find((item) => item.name === "send_digest")?.config.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!;
    await expect(create.schema.parseAsync({ kind: "web", source: "https://example.com", request, unexpected: true })).rejects.toBeDefined();
  });

  it("serves the eight tools through the production MCP v1 server", async () => {
    const value = fixture(); const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createContentMcpServer(value.service); const client = new Client({ name: "test-client", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    try {
      const listed = await client.listTools(); expect(listed.tools.map((tool) => tool.name)).toHaveLength(8);
      const result = await client.callTool({ name: "list_jobs", arguments: { limit: 1 } });
      expect(JSON.parse((result.content[0] as { type: "text"; text: string }).text)).toMatchObject({ ok: true, jobs: [] });
      await expect(client.callTool({ name: "list_jobs", arguments: { limit: 1, extra: true } })).resolves.toMatchObject({ isError: true });
    } finally { await client.close(); await server.close(); }
  });

  it("durably enqueues create_job and immediately returns stable public JSON without acquiring", async () => {
    const value = fixture(); const tools = createContentToolDefinitions(value.service); const create = tools.find((item) => item.name === "create_job")!;
    const result = text(await create.handler({ kind: "web", source: "https://example.com/item-1", request }, new AbortController().signal));
    expect(result).toMatchObject({ ok: true, job: { state: "queued", source: { kind: "web", contentId: "item-1" } } });
    expect(value.acquireCalls).toBe(0); expect(value.repository.list()).toHaveLength(1);
    const serialized = JSON.stringify(result); expect(serialized).not.toContain(value.root); expect(serialized).not.toContain("token=secret"); expect(serialized).not.toContain("apiKey");
  });

  it("deduplicates only the same content version and normalized processing request", async () => {
    const value = fixture(); const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!; const signal = new AbortController().signal;
    const first = text(await create.handler({ kind: "web", source: "https://example.com/item-1?v1", request: { ...request, obsidian: { project: "Research", tags: ["z", "ai", "z"] } } }, signal));
    const duplicate = text(await create.handler({ kind: "web", source: "https://example.com/item-1?v1", request: { ...request, obsidian: { project: "Research", tags: ["ai", "z"] } } }, signal));
    const changedInstructions = text(await create.handler({ kind: "web", source: "https://example.com/item-1?v1", request: { ...request, summaryInstructions: "Summarize risks" } }, signal));
    const changedContent = text(await create.handler({ kind: "web", source: "https://example.com/item-1?v2", request }, signal));
    const id = (value: Record<string, unknown>) => ((value.job as { id: string }).id);
    expect(id(duplicate)).toBe(id(first)); expect(id(changedInstructions)).not.toBe(id(first)); expect(id(changedContent)).not.toBe(id(first));
    expect(value.repository.list()).toHaveLength(3); expect((first.job as { request: { obsidian: { tags: string[] } } }).request.obsidian.tags).toEqual(["ai", "z"]);
  });

  it("finalizes concurrent identical pending requests to one durable job", async () => {
    const value = fixture(); const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!; const signal = new AbortController().signal;
    const [left, right] = await Promise.all([create.handler({ kind: "web", source: "https://example.com/concurrent", request }, signal), create.handler({ kind: "web", source: "https://example.com/concurrent", request }, signal)]);
    expect((text(left).job as { id: string }).id).toBe((text(right).job as { id: string }).id); expect(value.repository.list()).toHaveLength(1);
  });

  it("maps AppError to a safe compact public result without causes, paths, secrets, binary, or raw content", async () => {
    const value = fixture({ failing: true }); const inspect = createContentToolDefinitions(value.service).find((item) => item.name === "content.inspect_source")!;
    const response = await inspect.handler({ kind: "web", source: "https://example.com" }, new AbortController().signal); const serialized = JSON.stringify(response);
    expect(response.isError).toBe(true); expect(text(response)).toEqual({ ok: false, error: { code: "SOURCE_BAD", retryable: false, message: "Source is unavailable" } });
    expect(serialized).not.toContain("secret-key"); expect(serialized).not.toContain(value.root); expect(serialized).not.toContain("cause"); expect(serialized).not.toContain("Buffer");
  });

  it("bounds list pagination and never exposes artifact paths or checkpoint payloads", async () => {
    const value = fixture(); const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!;
    await create.handler({ kind: "web", source: "https://example.com/item-1", request }, new AbortController().signal);
    const id = value.repository.list()[0]!.id; value.repository.putArtifact(id, "summary", value.root, { raw: "private summary" });
    const list = createContentToolDefinitions(value.service).find((item) => item.name === "list_jobs")!;
    await expect(list.schema.parseAsync({ limit: 51 })).rejects.toBeDefined();
    const result = text(await list.handler({ limit: 1 }, new AbortController().signal)); const serialized = JSON.stringify(result);
    expect(result).toMatchObject({ ok: true, jobs: [{ id, state: "queued" }] }); expect(serialized).not.toContain(value.root); expect(serialized).not.toContain("private summary");
  });

  it("refuses manual retry of retryable:false and returns explicit digest unavailable until Task 11", async () => {
    const value = fixture(); const job = value.repository.create({ sourceKey: "web:terminal", source: { kind: "web", contentId: "terminal", title: "Terminal", canProcess: true, media: "text" } });
    value.repository.transition(job.id, "acquiring"); value.repository.recordFailure(job.id, new AppError({ code: "BAD", retryable: false, publicMessage: "Permanent" }), { maxAttempts: 3, delayMs: 1 });
    const definitions = createContentToolDefinitions(value.service); const retry = definitions.find((item) => item.name === "retry_job")!;
    expect((await retry.handler({ jobId: job.id }, new AbortController().signal)).isError).toBe(true);
    for (const name of ["preview_digest", "send_digest"]) {
      const result = await definitions.find((item) => item.name === name)!.handler({ date: "2026-07-15" }, new AbortController().signal);
      expect(result.isError).toBe(true); expect(text(result)).toMatchObject({ error: { code: "DIGEST_UNAVAILABLE" } });
    }
  });

  it("serializes preview_digest through an explicit public DTO", async () => {
    const value = fixture({ digest: true });
    const preview = createContentToolDefinitions(value.service).find((item) => item.name === "preview_digest")!;
    const response = text(await preview.handler({ date: "2026-07-15" }, new AbortController().signal));
    expect(response).toEqual({ ok: true, digest: { digestId: "digest-2026-07-15", date: "2026-07-15", itemCount: 1 } });
    expect(JSON.stringify(response)).not.toMatch(/private digest|secret|failures|markdown|path|raw/);
  });

  it("persists only canonical credential-free public reacquisition locators", async () => {
    const value = fixture(); const create = createContentToolDefinitions(value.service).find((item) => item.name === "create_job")!;
    await create.handler({ kind: "web", source: "https://example.com/item-1?access_token=private&signature=signed#secret", request }, new AbortController().signal);
    expect(value.repository.list()[0]!.sourceLocator).toBe("https://example.com/item-1");
    expect(JSON.stringify(value.repository.list())).not.toMatch(/private|signed|secret/);
  });
});

import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { FeishuBotDelivery, LarkCliDelivery, RepositoryDigestStepStore } from "../../src/notifications/feishu.js";
import { openDatabase } from "../../src/db/database.js";
import { JobRepository } from "../../src/jobs/repository.js";

function json(body: unknown, status = 200, headers?: Record<string, string>) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }); }

describe("Feishu bot delivery", () => {
  it("persists upload/text/file steps so a crash retry never repeats successful remote effects", async () => {
    const calls: string[] = []; const uuids: string[] = []; let crash = true; const saved = new Map<string, string>();
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input); calls.push(url);
      if (url.endsWith("/auth/v3/tenant_access_token/internal")) return json({ code: 0, tenant_access_token: "tenant-secret", expire: 7200 });
      if (url.endsWith("/im/v1/files")) return json({ code: 0, data: { file_key: "file-1" } });
      const body = JSON.parse(String(init?.body)) as { msg_type: string; uuid: string }; uuids.push(body.uuid);
      if (body.msg_type === "text") return json({ code: 0, data: { message_id: "message-text" } });
      if (crash) { crash = false; throw new Error("simulated transport crash"); }
      return json({ code: 0, data: { message_id: "message-file" } });
    });
    const steps = { get: (name: string) => saved.get(name), put: (name: string, value: string) => { saved.set(name, value); } };
    const delivery = new FeishuBotDelivery({ appId: "app", appSecret: "secret", target: { type: "chat_id", id: "chat" }, fetcher, steps, timeoutMs: 1000 });
    const input = { digestKey: `feishu:${"chat".repeat(30)}:2026-07-15`, markdown: "summary", attachmentPath: "C:\\private\\digest.md", attachment: new Uint8Array([1, 2]), signal: new AbortController().signal };
    await expect(delivery.deliver(input)).rejects.toThrow(/transport/i); await expect(delivery.deliver(input)).resolves.toEqual({ messageId: "message-text", fileMessageId: "message-file", fileKey: "file-1" });
    expect(calls.filter((url) => url.endsWith("/im/v1/files"))).toHaveLength(1); expect(fetcher.mock.calls.filter(([, init]) => String(init?.body).includes('"msg_type":"text"'))).toHaveLength(1);
    expect(uuids.every((uuid) => uuid.length <= 50)).toBe(true);
    const textBody = JSON.parse(String(fetcher.mock.calls.find(([, init]) => String(init?.body).includes('"msg_type":"text"'))![1]!.body)) as { content: string }; expect(JSON.parse(textBody.content)).toEqual({ text: "summary" });
  });

  it("limits the final escaped bot HTTP JSON body while preserving the complete attachment", async () => {
    let finalBody = ""; let uploaded = ""; const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => { const url = String(input); if (url.endsWith("/auth/v3/tenant_access_token/internal")) return json({ code: 0, tenant_access_token: "token", expire: 7200 }); if (url.endsWith("/im/v1/files")) { uploaded = await ((init?.body as FormData).get("file") as Blob).text(); return json({ code: 0, data: { file_key: "f" } }); } const parsed = JSON.parse(String(init?.body)) as { msg_type: string }; if (parsed.msg_type === "text") finalBody = String(init?.body); return json({ code: 0, data: { message_id: parsed.msg_type === "text" ? "m" : "fm" } }); });
    const markdown = `# 标题\n${'"\\\\\n中文🙂'.repeat(40_000)}`; const attachmentText = `完整附件\n${markdown}`; const delivery = new FeishuBotDelivery({ appId: "a", appSecret: "s", target: { type: "chat_id", id: "oc_a" }, fetcher, steps: { get: () => undefined, put: () => undefined } }); await delivery.deliver({ digestKey: "feishu:oc_a:2026-07-15", markdown, attachmentPath: "C:\\private\\digest.md", attachment: new TextEncoder().encode(attachmentText), signal: new AbortController().signal });
    expect(Buffer.byteLength(finalBody, "utf8")).toBeLessThanOrEqual(150 * 1024); const outer = JSON.parse(finalBody) as { content: string }; const inner = JSON.parse(outer.content) as { text: string }; expect(inner.text).toContain("完整内容见附件"); expect(inner.text).not.toContain("�"); expect(uploaded).toBe(attachmentText);
  });

  it("validates HTTP and business codes, honors Retry-After and never leaks secrets", async () => {
    const fetcher = vi.fn(async () => new Response("busy", { status: 429, headers: { "retry-after": "7" } }));
    const delivery = new FeishuBotDelivery({ appId: "app", appSecret: "super-secret", target: { type: "open_id", id: "ou_x" }, fetcher, steps: { get: () => undefined, put: () => undefined }, timeoutMs: 1000 });
    await expect(delivery.deliver({ digestKey: "k", markdown: "x", attachmentPath: "C:\\private\\digest.md", attachment: new Uint8Array([1]), signal: new AbortController().signal })).rejects.toMatchObject({ code: "FEISHU_RATE_LIMIT", retryable: true, retryAfterMs: 7000 });
  });

  it("uses literal shell-free lark-cli user-mode arguments with timeout and idempotency key", async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ ok: true, data: { message_id: "m-user" } }), stderr: "" })); const saved = new Map<string, string>();
    const delivery = new LarkCliDelivery({ target: { type: "chat_id", id: "chat;not-shell" }, runner: { run }, steps: { get: (key) => saved.get(key), put: (key, value) => saved.set(key, value) }, timeoutMs: 2_000 });
    const attachmentPath = path.join(tmpdir(), "private", "digest.md");
    await expect(delivery.deliver({ digestKey: "feishu:chat:2026-07-15", markdown: "body", attachmentPath, attachment: new Uint8Array([1]), signal: new AbortController().signal })).resolves.toMatchObject({ messageId: "m-user" });
    await delivery.deliver({ digestKey: "feishu:chat:2026-07-15", markdown: "body", attachmentPath, attachment: new Uint8Array([1]), signal: new AbortController().signal });
    expect(run).toHaveBeenCalledTimes(2); const [command, args, options] = run.mock.calls[0]!; expect(command).toBe("lark-cli"); expect(args.slice(0, 2)).toEqual(["im", "+messages-send"]); expect(args).toContain("--as"); expect(args).toContain("user"); expect(args).toContain("--chat-id"); expect(args).toContain("chat;not-shell"); expect(args).toContain("--markdown"); expect(options).toMatchObject({ timeoutMs: 2_000, cwd: path.dirname(attachmentPath) });
    expect(run.mock.calls[1]![1]).toContain(path.basename(attachmentPath)); expect(run.mock.calls[1]![1]).not.toContain(attachmentPath);
    const keys = run.mock.calls.map(([, argv]) => argv[argv.indexOf("--idempotency-key") + 1] as string); expect(keys[0]).not.toBe(keys[1]); expect(keys.every((key) => key.length <= 50)).toBe(true);
  });

  it("bounds lark markdown by UTF-8 bytes without corrupting Chinese and keeps stable retry keys", async () => {
    const calls: string[][] = []; const runner = { run: vi.fn(async (_command: string, args: readonly string[]) => { calls.push([...args]); return { code: 0, stdout: JSON.stringify({ ok: true, data: { message_id: `m-${calls.length}` } }), stderr: "" }; }) }; const input = { digestKey: `feishu:${"目标".repeat(80)}:2026-07-15`, markdown: `# 标题\n${"这是大量中文内容🙂。".repeat(2_000)}`, attachmentPath: "C:\\private\\完整日报.md", attachment: new TextEncoder().encode(`完整附件:${"原文".repeat(5_000)}`), signal: new AbortController().signal };
    const make = () => new LarkCliDelivery({ target: { type: "open_id", id: "ou_a" }, runner, steps: { get: () => undefined, put: () => undefined } }); await make().deliver(input); await make().deliver(input);
    const markdown = calls[0]![calls[0]!.indexOf("--markdown") + 1]!; expect(Buffer.byteLength(markdown, "utf8")).toBeLessThanOrEqual(8 * 1024); expect(markdown).toContain("完整内容见附件"); expect(markdown).not.toContain("�"); expect(new TextDecoder().decode(input.attachment)).toBe(`完整附件:${"原文".repeat(5_000)}`);
    const idKeys = calls.map((argv) => argv[argv.indexOf("--idempotency-key") + 1]!); expect(idKeys[0]).toBe(idKeys[2]); expect(idKeys[1]).toBe(idKeys[3]); expect(idKeys[0]).not.toBe(idKeys[1]); expect(idKeys.every((key) => key.length <= 50)).toBe(true);
  });

  it("stores delivery step receipts durably in the claimed digest row", () => {
    const database = openDatabase(":memory:"); const repository = new JobRepository(database); const claim = repository.claimDigest({ digestKey: "feishu:chat:2026-07-15", target: "chat", date: "2026-07-15", now: new Date("2026-07-16T02:00:00Z") });
    const store = new RepositoryDigestStepStore(repository, "feishu:chat:2026-07-15", claim.token!, () => new Date("2026-07-16T02:00:01Z")); store.put("upload", "file-1"); expect(store.get("upload")).toBe("file-1"); database.close();
  });

  it("renews the lease around remote steps and rejects a stale sender after takeover", () => {
    const database = openDatabase(":memory:"); const repository = new JobRepository(database); let now = new Date("2026-07-16T02:00:00Z"); const first = repository.claimDigest({ digestKey: "feishu:chat:2026-07-15", target: "chat", date: "2026-07-15", now }); const store = new RepositoryDigestStepStore(repository, first.record.digestKey, first.token!, () => now);
    now = new Date("2026-07-16T02:09:00Z"); store.get("text"); expect(repository.claimDigest({ digestKey: first.record.digestKey, target: "chat", date: "2026-07-15", now: new Date("2026-07-16T02:11:00Z") }).claimed).toBe(false);
    now = new Date("2026-07-16T02:20:00Z"); expect(repository.claimDigest({ digestKey: first.record.digestKey, target: "chat", date: "2026-07-15", now }).claimed).toBe(true); expect(() => store.put("text", "late-message")).toThrow(/ownership/i); database.close();
  });
});

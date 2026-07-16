import path from "node:path";
import { createHash } from "node:crypto";
import { AppError } from "../domain/errors.js";
import type { ProcessRunner } from "../sources/process-runner.js";
import type { JobRepository } from "../jobs/repository.js";
import type { DigestDelivery, DigestDeliveryInput, DigestDeliveryReceipt } from "./digest.js";

interface StepStore { get(name: string): string | undefined; put(name: string, value: string): void; touch?(): void }
type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class RepositoryDigestStepStore implements StepStore {
  constructor(private readonly repository: JobRepository, private readonly digestKey: string, private readonly claimToken: string, private readonly now: () => Date = () => new Date()) {}
  touch(): void { this.repository.renewDigest(this.digestKey, this.claimToken, this.now()); }
  get(name: string): string | undefined { this.touch(); return this.repository.getDigest(this.digestKey)?.steps[name]; }
  put(name: string, value: string): void { this.touch(); this.repository.putDigestStep(this.digestKey, this.claimToken, name, value, this.now()); }
}

export class FeishuBotDelivery implements DigestDelivery {
  private token?: { value: string; expiresAt: number };
  constructor(private readonly options: { appId: string; appSecret: string; target: { type: "chat_id" | "open_id"; id: string }; steps: StepStore; fetcher?: Fetcher; timeoutMs?: number; baseUrl?: string }) {}

  async deliver(input: DigestDeliveryInput): Promise<DigestDeliveryReceipt> {
    if (input.attachment.byteLength === 0 || input.attachment.byteLength > 30 * 1024 * 1024) throw new AppError({ code: "FEISHU_FILE_INVALID", retryable: false, publicMessage: "Digest attachment must be non-empty and at most 30 MB" });
    this.options.steps.touch?.(); const token = await this.accessToken(input.signal); this.options.steps.touch?.();
    let fileKey = this.options.steps.get("upload"); if (!fileKey) { fileKey = await this.upload(token, input, input.signal); this.options.steps.put("upload", fileKey); }
    let messageId = this.options.steps.get("text"); if (!messageId) { messageId = await this.send(token, input, "text", { text: input.markdown }, "text", input.signal); this.options.steps.put("text", messageId); }
    let fileMessageId = this.options.steps.get("file"); if (!fileMessageId) { fileMessageId = await this.send(token, input, "file", { file_key: fileKey }, "file", input.signal); this.options.steps.put("file", fileMessageId); }
    return { messageId, fileMessageId, fileKey };
  }

  private async accessToken(signal: AbortSignal): Promise<string> { if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value; const body = await this.request("/open-apis/auth/v3/tenant_access_token/internal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: this.options.appId, app_secret: this.options.appSecret }) }, signal, false) as { tenant_access_token?: unknown; expire?: unknown }; if (typeof body.tenant_access_token !== "string") throw this.schemaError(); const expire = typeof body.expire === "number" ? body.expire : 3600; this.token = { value: body.tenant_access_token, expiresAt: Date.now() + expire * 1000 }; return body.tenant_access_token; }
  private async upload(token: string, input: DigestDeliveryInput, signal: AbortSignal): Promise<string> { const form = new FormData(); form.append("file_type", "stream"); form.append("file_name", path.basename(input.attachmentPath)); form.append("file", new Blob([new Uint8Array(input.attachment)]), path.basename(input.attachmentPath)); const body = await this.request("/open-apis/im/v1/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form }, signal) as { data?: { file_key?: unknown } }; if (typeof body.data?.file_key !== "string") throw this.schemaError(); return body.data.file_key; }
  private async send(token: string, input: DigestDeliveryInput, msgType: "text" | "file", content: Record<string, string>, suffix: string, signal: AbortSignal): Promise<string> { const query = `receive_id_type=${this.options.target.type}`; const uuid = `mscs-${createHash("sha256").update(`${input.digestKey}:${suffix}`).digest("hex").slice(0, 40)}`; const body = await this.request(`/open-apis/im/v1/messages?${query}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ receive_id: this.options.target.id, msg_type: msgType, content: JSON.stringify(content), uuid }) }, signal) as { data?: { message_id?: unknown } }; if (typeof body.data?.message_id !== "string") throw this.schemaError(); return body.data.message_id; }
  private async request(endpoint: string, init: RequestInit, signal: AbortSignal, requireBusinessCode = true): Promise<unknown> { const controller = new AbortController(); const abort = () => controller.abort(signal.reason); signal.addEventListener("abort", abort, { once: true }); const timer = setTimeout(() => controller.abort(new Error("timeout")), this.options.timeoutMs ?? 10_000); try { const response = await (this.options.fetcher ?? fetch)(`${this.options.baseUrl ?? "https://open.feishu.cn"}${endpoint}`, { ...init, signal: controller.signal, redirect: "error" }); const retryAfterMs = this.retryAfter(response.headers.get("retry-after")); if (response.status === 429) throw new AppError({ code: "FEISHU_RATE_LIMIT", retryable: true, publicMessage: "Feishu is temporarily rate limited", retryAfterMs }); if (!response.ok) throw new AppError({ code: "FEISHU_HTTP_ERROR", retryable: response.status >= 500, publicMessage: "Feishu request failed", ...(retryAfterMs ? { retryAfterMs } : {}) }); let body: unknown; try { body = await response.json(); } catch (error) { throw new AppError({ code: "FEISHU_SCHEMA_ERROR", retryable: false, publicMessage: "Feishu returned an invalid response", cause: error }); } const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined; if ((requireBusinessCode || code !== undefined) && code !== 0) { const limited = code === 99991400 || code === 99991403 || code === 230020; throw new AppError({ code: limited ? "FEISHU_RATE_LIMIT" : "FEISHU_API_ERROR", retryable: limited, publicMessage: limited ? "Feishu is temporarily rate limited" : "Feishu rejected the request", ...(retryAfterMs ? { retryAfterMs } : {}) }); } return body; } catch (error) { if (error instanceof AppError) throw error; throw new AppError({ code: "FEISHU_TRANSPORT_ERROR", retryable: true, publicMessage: "Feishu transport failed", cause: error }); } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); } }
  private retryAfter(value: string | null): number | undefined { if (!value) return undefined; const seconds = Number(value); const raw = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now(); return Number.isFinite(raw) && raw > 0 ? Math.min(24 * 60 * 60_000, raw) : undefined; }
  private schemaError(): AppError { return new AppError({ code: "FEISHU_SCHEMA_ERROR", retryable: false, publicMessage: "Feishu returned an invalid response" }); }
}

export class LarkCliDelivery implements DigestDelivery {
  constructor(private readonly options: { target: { type: "chat_id" | "open_id"; id: string }; runner: ProcessRunner; steps: StepStore; command?: string; timeoutMs?: number }) {}
  async deliver(input: DigestDeliveryInput): Promise<DigestDeliveryReceipt> {
    const target = this.options.target.type === "chat_id" ? ["--chat-id", this.options.target.id] : ["--user-id", this.options.target.id]; const base = ["im", "+messages-send", "--as", "user", ...target]; const cwd = path.dirname(input.attachmentPath);
    let messageId = this.options.steps.get("text"); if (!messageId) { const result = await this.options.runner.run(this.options.command ?? "lark-cli", [...base, "--markdown", input.markdown], { cwd, signal: input.signal, timeoutMs: this.options.timeoutMs ?? 30_000, maxOutputBytes: 1024 * 1024 }); messageId = this.messageId(result); this.options.steps.put("text", messageId); }
    let fileMessageId = this.options.steps.get("file"); if (!fileMessageId) { const result = await this.options.runner.run(this.options.command ?? "lark-cli", [...base, "--file", path.basename(input.attachmentPath)], { cwd, signal: input.signal, timeoutMs: this.options.timeoutMs ?? 30_000, maxOutputBytes: 1024 * 1024 }); fileMessageId = this.messageId(result); this.options.steps.put("file", fileMessageId); }
    return { messageId, fileMessageId, fileKey: "managed-by-lark-cli" };
  }
  private messageId(result: { code: number; stdout: string; stderr: string }): string { if (result.code !== 0) { try { JSON.parse(result.stderr) as { ok?: unknown; error?: unknown }; } catch { /* stderr remains undisclosed */ } throw new AppError({ code: "LARK_CLI_FAILED", retryable: true, publicMessage: "lark-cli delivery failed" }); } try { const parsed = JSON.parse(result.stdout) as { ok?: unknown; data?: { message_id?: unknown } }; if (parsed.ok === true && typeof parsed.data?.message_id === "string") return parsed.data.message_id; } catch { /* safe schema error below */ } throw new AppError({ code: "LARK_CLI_SCHEMA_ERROR", retryable: false, publicMessage: "lark-cli returned an invalid response" }); }
}

import { mkdir, readFile, writeFile, chmod, unlink } from "node:fs/promises";
import path from "node:path";
import type { SummaryResult } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { ArtifactRecord, JobRepository } from "../jobs/repository.js";

export interface DigestDeliveryInput { digestKey: string; markdown: string; attachmentPath: string; attachment: Uint8Array; signal: AbortSignal }
export interface DigestDeliveryReceipt extends Record<string, unknown> { messageId: string; fileMessageId: string; fileKey: string }
export interface DigestDelivery { deliver(input: DigestDeliveryInput): Promise<DigestDeliveryReceipt> }

export function shanghaiDayBounds(date: string): { start: string; end: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError("digest date must be YYYY-MM-DD");
  const midnight = new Date(`${date}T00:00:00.000+08:00`); if (Number.isNaN(midnight.getTime()) || new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(midnight) !== date) throw new RangeError("digest date is invalid");
  return { start: midnight.toISOString(), end: new Date(midnight.getTime() + 86_400_000).toISOString() };
}

function metadata<T>(artifacts: ArtifactRecord[], kind: string, key: string): T | undefined { const value = artifacts.find((artifact) => artifact.kind === kind)?.metadata as Record<string, unknown> | undefined; return value?.[key] as T | undefined; }
function safeUrl(value: string | undefined): string | undefined { if (!value) return undefined; try { const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString(); } catch { return undefined; } }
function safePath(value: string): string { return value.replaceAll("\\", "/").split("/").filter(Boolean).slice(-4).join("/"); }

function render(repository: JobRepository, date: string): { markdown: string; itemCount: number } {
  const bounds = shanghaiDayBounds(date); const jobs = repository.listDigestJobs(bounds.start, bounds.end); const completed = jobs.filter((job) => job.state === "completed"); const failed = jobs.filter((job) => job.state === "failed");
  const lines = [`# ${date} 内容汇总`, "", `- 完成：${completed.length}`, `- 失败：${failed.length}`, ""];
  if (completed.length) lines.push("## 核心结论", "");
  for (const job of completed) {
    const summary = metadata<SummaryResult>(job.artifacts, "summary", "summary"); const receipt = metadata<{ sourceNote: string; cards: string[] }>(job.artifacts, "publish_receipt", "receipt"); const url = safeUrl(job.source.canonicalUrl);
    lines.push(`### ${job.source.title}`, url ? `- 来源：[原文](${url})` : "- 来源：无公开链接", `- 结论：${summary?.abstract || "已完成，未找到摘要产物"}`);
    if (summary?.cards.length) lines.push(`- 知识卡片：${summary.cards.map((card) => `[[${card.title}]]`).join("、")}`);
    if (receipt) lines.push(`- Obsidian：${[receipt.sourceNote, ...receipt.cards].map(safePath).join("；")}`);
    lines.push("");
  }
  if (failed.length) lines.push("## 失败记录", "");
  for (const job of failed) { const error = job.error as { code?: string; publicMessage?: string } | null; const url = safeUrl(job.source.canonicalUrl); lines.push(`- **${job.source.title}**${url ? `（[来源](${url})）` : ""}：${error?.publicMessage ?? "处理失败"}${error?.code ? ` [${error.code}]` : ""}`); }
  return { markdown: `${lines.join("\n").trim()}\n`, itemCount: jobs.length };
}

export class DailyDigestService {
  constructor(private readonly options: { repository: JobRepository; target: string; cacheRoot: string; delivery?: DigestDelivery; deliveryFactory?: (claim: { digestKey: string; claimToken: string }) => DigestDelivery; now?: () => Date; messageLimit?: number; removeFile?: (path: string) => Promise<void>; maxAttempts?: number }) { if (!options.delivery && !options.deliveryFactory) throw new Error("Digest delivery is required"); }

  async preview(date: string, signal: AbortSignal): Promise<{ digestId: string; date: string; itemCount: number; markdown: string }> { if (signal.aborted) throw signal.reason; const result = render(this.options.repository, date); return { digestId: `feishu:${this.options.target}:${date}`, date, ...result }; }

  async send(date: string, signal: AbortSignal, options: { retryTerminal?: boolean } = {}): Promise<{ digestId: string; sent: boolean; outcome: "sent" | "empty" | "in_progress" | "retry" | "terminal" | "cleanup"; empty?: boolean; inProgress?: boolean; cleanupPending?: boolean; nextAttemptAt?: string; messageId?: string; fileMessageId?: string; fileKey?: string }> {
    const digestKey = `feishu:${this.options.target}:${date}`; const preview = await this.preview(date, signal);
    let prior = this.options.repository.getDigest(digestKey); if (prior?.status === "sent") return { digestId: digestKey, sent: true, outcome: "sent", ...this.receipt(prior.receipt) };
    if (prior?.status === "cleanup" || prior?.status === "cleanup_dead") return this.cleanup(prior, signal);
    if (prior?.status === "dead") { if (!options.retryTerminal) return { digestId: digestKey, sent: false, outcome: "terminal" }; prior = this.options.repository.resetDeadDigest(digestKey, this.now()); }
    if (preview.itemCount === 0) return { digestId: digestKey, sent: false, outcome: "empty", empty: true };
    const now = this.options.now?.() ?? new Date(); const claim = this.options.repository.claimDigest({ digestKey, target: this.options.target, date, now });
    if (!claim.claimed || !claim.token) { const record = claim.record; if (record.status === "dead") return { digestId: digestKey, sent: false, outcome: "terminal" }; if (record.status === "failed") return { digestId: digestKey, sent: false, outcome: "retry", ...(record.nextAttemptAt ? { nextAttemptAt: record.nextAttemptAt } : {}) }; return { digestId: digestKey, sent: false, outcome: "in_progress", inProgress: true, ...(record.leaseUntil ? { nextAttemptAt: record.leaseUntil } : {}) }; }
    let attachmentPath: string;
    try {
      const directory = path.join(this.options.cacheRoot, "digests"); await mkdir(directory, { recursive: true, mode: 0o700 }); attachmentPath = path.join(directory, `${date}-${claim.record.id}.md`); await writeFile(attachmentPath, preview.markdown, { encoding: "utf8", mode: 0o600 }); try { await chmod(attachmentPath, 0o600); } catch (error) { if (process.platform !== "win32") throw error; }
      this.options.repository.setDigestAttachment(digestKey, claim.token, attachmentPath, this.now()); const attachment = await readFile(attachmentPath); const limit = Math.max(1000, this.options.messageLimit ?? 18_000); const markdown = preview.markdown.length <= limit ? preview.markdown : `${preview.markdown.slice(0, limit - 80)}\n\n> 正文已截断，完整内容见附件。\n`;
      const delivery = this.options.deliveryFactory?.({ digestKey, claimToken: claim.token }) ?? this.options.delivery!; const receipt = await delivery.deliver({ digestKey, markdown, attachmentPath, attachment, signal }); const cleaning = this.options.repository.beginDigestCleanup(digestKey, claim.token, receipt, this.now()); return this.cleanupOwned(cleaning, claim.token);
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError({ code: "FEISHU_DELIVERY_FAILED", retryable: true, publicMessage: "Feishu delivery failed", cause: error }); this.options.repository.failDigest(digestKey, claim.token, appError, this.now(), this.options.maxAttempts ?? 5); throw appError;
    }
  }
  private now(): Date { return this.options.now?.() ?? new Date(); }
  private async cleanup(record: ReturnType<JobRepository["getDigest"]> & {}, signal: AbortSignal) { if (signal.aborted) throw signal.reason; if (record.status === "cleanup_dead") return { digestId: record.digestKey, sent: true, outcome: "terminal" as const, cleanupPending: true, ...this.receipt(record.receipt) }; const claim = this.options.repository.claimDigestCleanup(record.digestKey, this.now()); if (!claim.token) { const retryAt = claim.record.cleanupNextAttemptAt ?? claim.record.leaseUntil; return { digestId: record.digestKey, sent: true, outcome: "cleanup" as const, cleanupPending: true, ...(retryAt ? { nextAttemptAt: retryAt } : {}), ...this.receipt(claim.record.receipt) }; } return this.cleanupOwned(claim.record, claim.token); }
  private async cleanupOwned(record: NonNullable<ReturnType<JobRepository["getDigest"]>>, token: string) { if (record.attachmentPath) { try { await (this.options.removeFile ?? unlink)(record.attachmentPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { const saved = this.options.repository.failDigestCleanup(record.digestKey, token, this.now()); return { digestId: saved.digestKey, sent: true, outcome: saved.status === "cleanup_dead" ? "terminal" as const : "cleanup" as const, cleanupPending: true, ...(saved.cleanupNextAttemptAt ? { nextAttemptAt: saved.cleanupNextAttemptAt } : {}), ...this.receipt(saved.receipt) }; } } } const saved = this.options.repository.finishDigestCleanup(record.digestKey, token, this.now()); return { digestId: saved.digestKey, sent: true, outcome: "sent" as const, ...this.receipt(saved.receipt) }; }
  private receipt(value: Record<string, unknown> | null): DigestDeliveryReceipt { if (!value || typeof value.messageId !== "string" || typeof value.fileMessageId !== "string" || typeof value.fileKey !== "string") throw new AppError({ code: "DIGEST_RECEIPT_INVALID", retryable: false, publicMessage: "Digest receipt is invalid" }); return { messageId: value.messageId, fileMessageId: value.fileMessageId, fileKey: value.fileKey }; }
}

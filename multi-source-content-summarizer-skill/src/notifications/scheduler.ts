const DAY = 86_400_000;
const OFFSET = 8 * 60 * 60_000;
function localDate(now: Date): string { return new Date(now.getTime() + OFFSET).toISOString().slice(0, 10); }
function addDays(date: string, days: number): string { return new Date(new Date(`${date}T00:00:00.000Z`).getTime() + days * DAY).toISOString().slice(0, 10); }
function dueFor(date: string): Date { return new Date(`${addDays(date, 1)}T02:00:00.000Z`); }

export function nextShanghaiDigestRun(now: Date): { date: string; at: Date } { const today = localDate(now); const yesterday = addDays(today, -1); const todayTen = dueFor(yesterday); return now < todayTen ? { date: yesterday, at: todayTen } : { date: today, at: dueFor(today) }; }

interface SendResult { sent?: boolean; outcome?: "sent" | "empty" | "in_progress" | "retry" | "terminal" | "cleanup"; nextAttemptAt?: string }
export class DigestScheduler {
  private timer: unknown; private running = false; private inFlight = false; private active?: { date: string; at: Date };
  constructor(private readonly options: { send(date: string, signal: AbortSignal): Promise<SendResult>; now?: () => Date; retryDelayMs?: number; setTimer?: (callback: () => void, delay: number) => unknown; clearTimer?: (timer: unknown) => void }) {}
  start(): void { if (this.running) return; this.running = true; const now = this.now(); const yesterday = addDays(localDate(now), -1); const todayTen = dueFor(yesterday); this.arm({ date: yesterday, at: now >= todayTen ? now : todayTen }); }
  stop(): void { this.running = false; if (this.timer !== undefined) (this.options.clearTimer ?? clearTimeout)(this.timer as never); this.timer = undefined; }
  private now(): Date { return this.options.now?.() ?? new Date(); }
  private arm(run: { date: string; at: Date }): void { if (!this.running) return; this.active = run; if (this.timer !== undefined) (this.options.clearTimer ?? clearTimeout)(this.timer as never); const delay = Math.max(0, run.at.getTime() - this.now().getTime()); const callback = () => { void this.fire(run).catch(() => undefined); }; this.timer = (this.options.setTimer ?? setTimeout)(callback, delay); }
  private async fire(run: { date: string; at: Date }): Promise<void> { if (!this.running || this.inFlight || this.active !== run) return; const now = this.now(); if (now < run.at) { this.arm(run); return; } this.inFlight = true; try { const result = await this.options.send(run.date, new AbortController().signal); if (!this.running) return; const outcome = result.outcome ?? (result.sent ? "sent" : "retry"); if (outcome === "sent" || outcome === "empty" || outcome === "terminal") this.arm({ date: addDays(run.date, 1), at: dueFor(addDays(run.date, 1)) }); else this.arm({ date: run.date, at: this.retryAt(result.nextAttemptAt) }); } catch { if (this.running) this.arm({ date: run.date, at: new Date(this.now().getTime() + (this.options.retryDelayMs ?? 60_000)) }); } finally { this.inFlight = false; } }
  private retryAt(value: string | undefined): Date { const now = this.now(); const parsed = value ? new Date(value) : new Date(now.getTime() + (this.options.retryDelayMs ?? 60_000)); if (Number.isNaN(parsed.getTime())) return new Date(now.getTime() + (this.options.retryDelayMs ?? 60_000)); return new Date(Math.max(now.getTime() + 1_000, parsed.getTime())); }
}
export const FEISHU_DIGEST_CRON = "0 10 * * *";
export const FEISHU_DIGEST_TIMEZONE = "Asia/Shanghai";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
function day(date: Date): string { return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10); }
export function nextShanghaiDigestRun(now: Date): { date: string; at: Date } { const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS); const today = local.toISOString().slice(0, 10); const ten = new Date(`${today}T02:00:00.000Z`); if (now < ten) { const yesterday = new Date(new Date(`${today}T00:00:00.000Z`).getTime() - 86_400_000).toISOString().slice(0, 10); return { date: yesterday, at: ten }; } const tomorrow = new Date(new Date(`${today}T00:00:00.000Z`).getTime() + 86_400_000).toISOString().slice(0, 10); return { date: today, at: new Date(`${tomorrow}T02:00:00.000Z`) }; }
export class DigestScheduler {
  private timer: unknown; private running = false; private scheduled?: { date: string; at: Date }; private readonly triggered = new Set<string>();
  constructor(private readonly options: { send(date: string, signal: AbortSignal): Promise<unknown>; now?: () => Date; setTimer?: (callback: () => void, delay: number) => unknown; clearTimer?: (timer: unknown) => void }) {}
  start(): void { if (this.running) return; this.running = true; this.schedule(); }
  stop(): void { this.running = false; if (this.timer !== undefined) (this.options.clearTimer ?? clearTimeout)(this.timer as never); this.timer = undefined; }
  private schedule(): void { if (!this.running) return; const now = this.options.now?.() ?? new Date(); this.scheduled = nextShanghaiDigestRun(now); const callback = () => void this.fire(this.scheduled!); this.timer = (this.options.setTimer ?? setTimeout)(callback, Math.max(0, this.scheduled.at.getTime() - now.getTime())); }
  private async fire(run: { date: string; at: Date }): Promise<void> { if (!this.running) return; const now = this.options.now?.() ?? new Date(); if (now.getTime() < run.at.getTime()) { this.schedule(); return; } const key = run.at.toISOString(); if (this.triggered.has(key)) return; this.triggered.add(key); try { await this.options.send(run.date, new AbortController().signal); } finally { if (this.running) this.schedule(); } }
}
export const FEISHU_DIGEST_CRON = "0 10 * * *";
export const FEISHU_DIGEST_TIMEZONE = "Asia/Shanghai";

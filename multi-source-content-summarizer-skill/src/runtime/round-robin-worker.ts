import type { RunOnceWorker } from "../jobs/worker-loop.js";

export class RoundRobinWorker implements RunOnceWorker {
  private next = 0;

  constructor(private readonly workers: readonly RunOnceWorker[]) {
    if (workers.length === 0) throw new RangeError("RoundRobinWorker needs at least one worker");
  }

  async runOnce(signal: AbortSignal): Promise<unknown | undefined> {
    const start = this.next % this.workers.length;
    this.next = (this.next + 1) % this.workers.length;
    for (let offset = 0; offset < this.workers.length; offset += 1) {
      const worker = this.workers[(start + offset) % this.workers.length]!;
      const result = await worker.runOnce(signal);
      if (result !== undefined) return result;
    }
    return undefined;
  }
}

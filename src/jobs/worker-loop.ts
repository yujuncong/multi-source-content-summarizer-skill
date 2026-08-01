import { AppError } from "../domain/errors.js";
export interface RunOnceWorker { runOnce(signal: AbortSignal): Promise<unknown | undefined> }
export type WorkerRunner = RunOnceWorker;
export interface WorkerLoopOptions {
  worker: RunOnceWorker;
  signal: AbortSignal;
  writeError?: (message: string) => void;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  idleDelayMs?: number;
  errorBaseDelayMs?: number;
  errorMaxDelayMs?: number;
}

async function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function runWorkerLoop(options: WorkerLoopOptions): Promise<void> {
  const sleep = options.sleep ?? abortableSleep; const writeError = options.writeError ?? ((message: string) => process.stderr.write(message));
  const idleDelay = Math.max(1, options.idleDelayMs ?? 1_000); const errorBase = Math.max(1, options.errorBaseDelayMs ?? 1_000); const errorMax = Math.max(errorBase, options.errorMaxDelayMs ?? 30_000); let consecutiveErrors = 0;
  while (!options.signal.aborted) {
    try {
      const result = await options.worker.runOnce(options.signal); consecutiveErrors = 0;
      if (result === undefined) await sleep(idleDelay, options.signal);
    } catch (error) {
      if (options.signal.aborted) break;
      if (!(error instanceof AppError)) throw error;
      const safeCode = /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : "JOB_ERROR";
      writeError(`[worker] job_error code=${safeCode} retryable=${String(error.retryable)}\n`);
      const delay = Math.min(errorMax, errorBase * 2 ** Math.min(consecutiveErrors, 10)); consecutiveErrors += 1;
      await sleep(delay, options.signal);
    }
  }
}

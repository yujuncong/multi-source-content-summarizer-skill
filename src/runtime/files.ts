import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  delayMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}

const transientWindowsErrors = new Set(["EACCES", "EBUSY", "EPERM"]);

export async function renameDirectoryWithRetry(source: string, target: string, options: RenameRetryOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const baseDelayMs = options.delayMs ?? 10;
  const maxAttempts = options.maxAttempts ?? 8;
  for (let attempt = 1; ; attempt += 1) {
    options.signal?.throwIfAborted();
    try { await rename(source, target); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || !code || !transientWindowsErrors.has(code) || attempt >= maxAttempts) throw error;
      await delay(baseDelayMs * (2 ** (attempt - 1)), undefined, options.signal ? { signal: options.signal } : undefined);
    }
  }
}

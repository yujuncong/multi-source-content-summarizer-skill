import { spawn } from "node:child_process";
import { AppError } from "../domain/errors.js";

export interface ProcessResult { code: number; stdout: string; stderr: string; }
export interface ProcessRunOptions { cwd?: string; signal: AbortSignal; timeoutMs?: number; maxOutputBytes?: number; }
export interface ProcessRunner { run(command: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult>; }

function processError(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }

export class SafeProcessRunner implements ProcessRunner {
  async run(command: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs ?? 120_000; const maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024;
    if (!command || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 3_600_000 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 64 * 1024 * 1024) throw processError("PROCESS_CONFIG_INVALID", "Process safety limits are invalid");
    if (options.signal.aborted) throw processError("PROCESS_ABORTED", "Process was cancelled");
    return await new Promise<ProcessResult>((resolve, reject) => {
      const child = spawn(command, [...args], { cwd: options.cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const stdout: Buffer[] = []; const stderr: Buffer[] = []; let bytes = 0; let settled = false; let timer: NodeJS.Timeout | undefined;
      const finish = (error?: AppError, result?: ProcessResult) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); options.signal.removeEventListener("abort", abort); if (error) reject(error); else resolve(result!); };
      const terminate = (error: AppError) => { child.kill("SIGKILL"); finish(error); };
      const abort = () => terminate(processError("PROCESS_ABORTED", "Process was cancelled"));
      const collect = (chunks: Buffer[]) => (chunk: Buffer) => { if (settled) return; bytes += chunk.length; if (bytes > maxOutputBytes) { terminate(processError("PROCESS_OUTPUT_LIMIT", "Process output exceeded its safety limit")); return; } chunks.push(Buffer.from(chunk)); };
      child.stdout.on("data", collect(stdout)); child.stderr.on("data", collect(stderr)); child.once("error", () => finish(processError("PROCESS_START_FAILED", "External process could not be started"))); child.once("close", (code) => finish(undefined, { code: code ?? -1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
      options.signal.addEventListener("abort", abort, { once: true }); if (options.signal.aborted) { abort(); return; } timer = setTimeout(() => terminate(processError("PROCESS_TIMEOUT", "External process timed out", true)), timeoutMs); timer.unref();
    });
  }
}

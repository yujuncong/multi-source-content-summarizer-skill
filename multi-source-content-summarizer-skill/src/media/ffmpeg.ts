import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";

import { AppError } from "../domain/errors.js";

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => Pick<ChildProcessWithoutNullStreams, "stdout" | "stderr" | "once" | "on">;

export interface RunProcessOptions {
  spawn?: SpawnProcess;
  stderrLimitBytes?: number;
  sensitivePaths?: readonly string[];
}

export interface ProcessResult { stdout: string; stderr: string }

function boundedAppend(current: Buffer, chunk: Buffer, limit: number): Buffer {
  if (limit <= 0) return Buffer.alloc(0);
  const combined = Buffer.concat([current, chunk]);
  return combined.length <= limit ? combined : combined.subarray(combined.length - limit);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeProcessError(value: string, sensitivePaths: readonly string[] = []): string {
  let clean = value;
  for (const sensitivePath of [...sensitivePaths].sort((a, b) => b.length - a.length)) {
    if (sensitivePath) clean = clean.replace(new RegExp(escapeRegExp(sensitivePath), "gi"), "[path]");
  }
  clean = clean
    .replace(/\b(token|api[_-]?key|secret|password|authorization)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s]+/gi, "[url]");
  return clean.replace(/[\r\n\t]+/g, " ").trim();
}

export async function runProcess(binary: string, args: readonly string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
  const spawn = options.spawn ?? (nodeSpawn as SpawnProcess);
  const limit = Math.max(0, options.stderrLimitBytes ?? 8_192);
  return await new Promise<ProcessResult>((resolve, reject) => {
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let settled = false;
    const child = spawn(binary, [...args], { shell: false, windowsHide: true });
    child.stdout.on("data", (chunk: Buffer | string) => { stdout = boundedAppend(stdout, Buffer.from(chunk), 64 * 1024); });
    child.stderr.on("data", (chunk: Buffer | string) => { stderr = boundedAppend(stderr, Buffer.from(chunk), limit); });
    child.once("error", (cause: unknown) => {
      if (settled) return; settled = true;
      reject(new AppError({ code: "MEDIA_TOOL_UNAVAILABLE", retryable: false, publicMessage: "Media processing tool could not be started", cause }));
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return; settled = true;
      const stdoutText = stdout.toString("utf8"); const stderrText = stderr.toString("utf8");
      if (code === 0) { resolve({ stdout: stdoutText, stderr: stderrText }); return; }
      const detail = sanitizeProcessError(stderrText, options.sensitivePaths).slice(-Math.min(limit, 256));
      reject(new AppError({ code: "MEDIA_PROCESS_FAILED", retryable: false, publicMessage: `Media processing failed${signal ? ` (${signal})` : ""}${detail ? `: ${detail}` : ""}` }));
    });
  });
}

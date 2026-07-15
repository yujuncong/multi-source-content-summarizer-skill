import type { SpawnOptionsWithoutStdio } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";

import { AppError } from "../domain/errors.js";

interface ProcessStream { on(event: "data", listener: (chunk: Buffer | string) => void): unknown }
export interface SpawnedProcess {
  stdout: ProcessStream;
  stderr: ProcessStream;
  once(event: "error", listener: (error: unknown) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | string | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}
export type SpawnProcess = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => SpawnedProcess;

export interface RunProcessOptions {
  spawn?: SpawnProcess;
  stderrLimitBytes?: number;
  stdoutLimitBytes?: number;
  sensitivePaths?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface ProcessResult { stdout: string; stderr: string }
export interface SceneMetadata { timestampMs: number; sceneScore: number }

function boundedAppend(current: string, chunk: string, limit: number): string {
  const combined = current + chunk;
  return combined.length <= limit ? combined : combined.slice(-limit);
}
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function sanitizeProcessError(value: string, sensitivePaths: readonly string[] = []): string {
  let clean = value;
  for (const sensitivePath of [...sensitivePaths].sort((a, b) => b.length - a.length)) {
    if (sensitivePath) clean = clean.replace(new RegExp(escapeRegExp(sensitivePath), "gi"), "[path]");
  }
  return clean
    .replace(/\b(token|api[_-]?key|secret|password|authorization)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/[\r\n\t]+/g, " ").trim();
}

class StreamingErrorSanitizer {
  private secretActive = false;
  private output = "";
  constructor(private readonly limit: number, private readonly paths: readonly string[]) {}
  push(chunk: Buffer | string): void {
    let value = String(chunk);
    while (value) {
      if (this.secretActive) {
        const end = value.search(/[\s,;]/);
        if (end < 0) return;
        this.secretActive = false;
        value = value.slice(end);
      }
      const match = /\b(token|api[_-]?key|secret|password|authorization)\s*[=:]\s*/i.exec(value);
      if (!match || match.index === undefined) {
        this.output = boundedAppend(this.output, sanitizeProcessError(value, this.paths), this.limit);
        return;
      }
      this.output = boundedAppend(this.output, sanitizeProcessError(value.slice(0, match.index), this.paths) + `${match[1]}=[redacted]`, this.limit);
      value = value.slice(match.index + match[0].length);
      const end = value.search(/[\s,;]/);
      if (end < 0) { this.secretActive = true; return; }
      value = value.slice(end);
    }
  }
  value(): string { return this.output.trim(); }
}

export function parseSceneMetadata(stderr: string): SceneMetadata[] {
  const result: SceneMetadata[] = [];
  let timestampMs: number | undefined;
  const tokens = /\b(?:pts_time[:=]([0-9]+(?:\.[0-9]+)?)|lavfi\.scene_score=([0-9]+(?:\.[0-9]+)?))/g;
  for (const token of stderr.matchAll(tokens)) {
    if (token[1] !== undefined) timestampMs = Math.round(Number(token[1]) * 1000);
    if (token[2] !== undefined && timestampMs !== undefined) {
      result.push({ timestampMs, sceneScore: Number(token[2]) });
      timestampMs = undefined;
    }
  }
  return result.filter((item) => Number.isFinite(item.timestampMs) && Number.isFinite(item.sceneScore));
}

export async function runProcess(binary: string, args: readonly string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnProcess);
  const stderrLimit = Math.max(1, options.stderrLimitBytes ?? 8_192);
  const stdoutLimit = Math.max(1, options.stdoutLimitBytes ?? 64 * 1024);
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a finite positive number");
  if (options.signal?.aborted) throw new AppError({ code: "MEDIA_PROCESS_ABORTED", retryable: false, publicMessage: "Media processing was cancelled" });
  return await new Promise<ProcessResult>((resolve, reject) => {
    let stdout = ""; let settled = false;
    const sanitizer = new StreamingErrorSanitizer(stderrLimit, options.sensitivePaths ?? []);
    let child: SpawnedProcess;
    try {
      child = spawn(binary, [...args], { shell: false, windowsHide: true });
    } catch (cause) {
      reject(new AppError({ code: "MEDIA_TOOL_UNAVAILABLE", retryable: false, publicMessage: "Media processing tool could not be started", cause }));
      return;
    }
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
    const fail = (error: AppError) => { if (settled) return; settled = true; cleanup(); try { child.kill("SIGKILL"); } catch { /* process already gone */ } reject(error); };
    const abort = () => fail(new AppError({ code: "MEDIA_PROCESS_ABORTED", retryable: false, publicMessage: "Media processing was cancelled" }));
    const timer = setTimeout(() => fail(new AppError({ code: "MEDIA_PROCESS_TIMEOUT", retryable: true, publicMessage: "Media processing timed out" })), timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => { stdout = boundedAppend(stdout, String(chunk), stdoutLimit); });
    child.stderr.on("data", (chunk) => sanitizer.push(chunk));
    child.once("error", (cause) => fail(new AppError({ code: "MEDIA_TOOL_UNAVAILABLE", retryable: false, publicMessage: "Media processing tool could not be started", cause })));
    child.once("close", (code, signal) => {
      if (settled) return; settled = true; cleanup();
      const stderr = sanitizer.value();
      if (code === 0) { resolve({ stdout, stderr }); return; }
      reject(new AppError({ code: "MEDIA_PROCESS_FAILED", retryable: false, publicMessage: `Media processing failed${signal ? ` (${signal})` : ""}${stderr ? `: ${stderr.slice(-256)}` : ""}` }));
    });
  });
}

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
  onSanitizerState?: (state: SanitizerState) => void;
}
export interface ProcessResult { stdout: string; stderr: string; sceneMetadata: SceneMetadata[]; sceneMetadataOverflow: boolean }
export interface SceneMetadata { timestampMs: number; sceneScore: number }
export interface SanitizerState { pendingBytes: number; outputBytes: number }

function boundedAppend(current: string, chunk: string, limit: number): string {
  const combined = Buffer.concat([Buffer.from(current), Buffer.from(chunk)]);
  if (combined.length <= limit) return combined.toString("utf8");
  let start = combined.length - limit;
  while (start < combined.length && (combined[start]! & 0xc0) === 0x80) start += 1;
  return combined.subarray(start).toString("utf8");
}
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function sanitizeProcessError(value: string, sensitivePaths: readonly string[] = []): string {
  let clean = value;
  for (const sensitivePath of [...sensitivePaths].sort((a, b) => b.length - a.length)) {
    if (sensitivePath) clean = clean.replace(new RegExp(escapeRegExp(sensitivePath), "gi"), "[path]");
  }
  return clean
    .replace(/\bauthorization\s*[=:]\s*[^\r\n,;]*/gi, "Authorization=[redacted]")
    .replace(/\b(token|api[_-]?key|secret|password|authorization)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/[\r\n\t]+/g, " ").trim();
}

class StreamingErrorSanitizer {
  private secretTerminator: RegExp | undefined;
  private urlActive = false;
  private pending = "";
  private output = "";
  constructor(private readonly limit: number, private readonly paths: readonly string[], private readonly observer?: (state: SanitizerState) => void) {}
  push(chunk: Buffer | string): void {
    this.pending += String(chunk);
    this.drain(false);
    this.observe();
  }
  private observe(): void { this.observer?.({ pendingBytes: Buffer.byteLength(this.pending), outputBytes: Buffer.byteLength(this.output) }); }
  private append(value: string): void { this.output = boundedAppend(this.output, value.replace(/[\r\n\t]+/g, " "), this.limit); }
  private drain(final: boolean): void {
    while (this.pending) {
      if (this.secretTerminator) {
        const end = this.pending.search(this.secretTerminator);
        if (end < 0) { this.pending = ""; return; }
        this.secretTerminator = undefined;
        this.pending = this.pending.slice(end);
        continue;
      }
      if (this.urlActive) {
        const end = this.pending.search(/\s/);
        if (end < 0) { this.pending = ""; return; }
        this.urlActive = false;
        this.pending = this.pending.slice(end);
        continue;
      }
      const candidates: Array<{ start: number; end: number; kind: "path" | "secret" | "url"; label?: string }> = [];
      const lower = this.pending.toLowerCase();
      for (const sensitivePath of this.paths) {
        if (!sensitivePath) continue;
        const start = lower.indexOf(sensitivePath.toLowerCase());
        if (start >= 0) candidates.push({ start, end: start + sensitivePath.length, kind: "path" });
      }
      const secret = /\b(token|api[_-]?key|secret|password|authorization)\s*[=:]\s*/i.exec(this.pending);
      if (secret?.index !== undefined) candidates.push({ start: secret.index, end: secret.index + secret[0].length, kind: "secret", label: secret[1] });
      const url = /https?:\/\//i.exec(this.pending);
      if (url?.index !== undefined) candidates.push({ start: url.index, end: url.index + url[0].length, kind: "url" });
      candidates.sort((a, b) => a.start - b.start || b.end - a.end);
      const match = candidates[0];
      if (!match) {
        if (final) { this.append(sanitizeProcessError(this.pending, this.paths)); this.pending = ""; return; }
        const carry = Math.max(32, ...this.paths.map((value) => value.length));
        const flushLength = Math.max(0, this.pending.length - carry);
        if (!flushLength) return;
        this.append(this.pending.slice(0, flushLength));
        this.pending = this.pending.slice(flushLength);
        continue;
      }
      this.append(this.pending.slice(0, match.start));
      this.pending = this.pending.slice(match.end);
      if (match.kind === "path") { this.append("[path]"); continue; }
      if (match.kind === "url") { this.append("[url]"); this.urlActive = true; continue; }
      this.append(`${match.label}=[redacted]`);
      this.secretTerminator = match.label?.toLowerCase() === "authorization" ? /[\r\n,;]/ : /[\s,;]/;
    }
  }
  value(): string { this.drain(true); this.observe(); return this.output.trim(); }
}

class SceneMetadataCollector {
  private pending = "";
  private timestampMs: number | undefined;
  readonly items: SceneMetadata[] = [];
  overflow = false;
  push(chunk: Buffer | string): void {
    this.pending += String(chunk);
    const tokens = /\b(?:pts_time[:=]([0-9]+(?:\.[0-9]+)?)|lavfi\.scene_score=([0-9]+(?:\.[0-9]+)?))/g;
    let consumed = 0;
    for (const token of this.pending.matchAll(tokens)) {
      consumed = (token.index ?? 0) + token[0].length;
      if (token[1] !== undefined) this.timestampMs = Math.round(Number(token[1]) * 1000);
      if (token[2] !== undefined && this.timestampMs !== undefined) {
        if (this.items.length < 10_000) this.items.push({ timestampMs: this.timestampMs, sceneScore: Number(token[2]) }); else this.overflow = true;
        this.timestampMs = undefined;
      }
    }
    this.pending = this.pending.slice(consumed).slice(-512);
  }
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
    const sanitizer = new StreamingErrorSanitizer(stderrLimit, options.sensitivePaths ?? [], options.onSanitizerState);
    const sceneCollector = new SceneMetadataCollector();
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
    if (options.signal?.aborted) { abort(); return; }
    child.stdout.on("data", (chunk) => { stdout = boundedAppend(stdout, String(chunk), stdoutLimit); });
    child.stderr.on("data", (chunk) => { sanitizer.push(chunk); sceneCollector.push(chunk); });
    child.once("error", (cause) => fail(new AppError({ code: "MEDIA_TOOL_UNAVAILABLE", retryable: false, publicMessage: "Media processing tool could not be started", cause })));
    child.once("close", (code, signal) => {
      if (settled) return; settled = true; cleanup();
      const stderr = sanitizer.value();
      if (code === 0) { resolve({ stdout, stderr, sceneMetadata: sceneCollector.items, sceneMetadataOverflow: sceneCollector.overflow }); return; }
      reject(new AppError({ code: "MEDIA_PROCESS_FAILED", retryable: false, publicMessage: `Media processing failed${signal ? ` (${signal})` : ""}${stderr ? `: ${stderr.slice(-256)}` : ""}` }));
    });
  });
}

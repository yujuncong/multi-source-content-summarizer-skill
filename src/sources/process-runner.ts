import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { AppError } from "../domain/errors.js";

export interface ProcessResult { code: number; stdout: string; stderr: string; }
export interface ProcessRunOptions { cwd?: string; signal: AbortSignal; timeoutMs?: number; maxOutputBytes?: number; }
export interface ProcessRunner { run(command: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult>; }
function processError(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }
export function windowsTreeKillArgs(pid: number): readonly string[] { return ["/PID", String(pid), "/T", "/F"]; }
export function windowsTreeKillPath(environment: NodeJS.ProcessEnv = process.env): string | undefined { const root = environment.SystemRoot ?? environment.SYSTEMROOT; if (!root || root.includes("\0") || !path.win32.isAbsolute(root)) return undefined; const resolved = path.win32.resolve(root); if (!/^[A-Za-z]:\\[^\r\n]+$/.test(resolved)) return undefined; const candidate = path.win32.join(resolved, "System32", "taskkill.exe"); return path.win32.relative(resolved, candidate).startsWith("..") ? undefined : candidate; }
type WindowsTreeKiller = (pid: number) => Promise<boolean>;
const defaultWindowsTreeKiller: WindowsTreeKiller = async (pid) => await new Promise((resolve) => { const executable = windowsTreeKillPath(); if (!executable) { resolve(false); return; } try { const killer = spawn(executable, [...windowsTreeKillArgs(pid)], { shell: false, windowsHide: true, stdio: "ignore" }); killer.once("error", () => resolve(false)); killer.once("close", (code) => resolve(code === 0)); } catch { resolve(false); } });

export class SafeProcessRunner implements ProcessRunner {
  constructor(private readonly windowsTreeKiller: WindowsTreeKiller = defaultWindowsTreeKiller) {}
  async run(command: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs ?? 120_000; const maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024;
    if (!command || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 3_600_000 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 64 * 1024 * 1024) throw processError("PROCESS_CONFIG_INVALID", "Process safety limits are invalid"); if (options.signal.aborted) throw processError("PROCESS_ABORTED", "Process was cancelled");
    return await new Promise<ProcessResult>((resolve, reject) => {
      let child: ChildProcessByStdio<null, Readable, Readable>; try { child = spawn(command, [...args], { cwd: options.cwd, shell: false, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); } catch { reject(processError("PROCESS_START_FAILED", "External process could not be started")); return; }
      const stdout: Buffer[] = []; const stderr: Buffer[] = []; let bytes = 0; let settled = false; let terminal: AppError | undefined; let timer: NodeJS.Timeout | undefined; let grace: NodeJS.Timeout | undefined; let closed = false; let closeCode: number | null = null; let treeKillDone = process.platform !== "win32";
      const cleanup = () => { if (timer) clearTimeout(timer); if (grace) clearTimeout(grace); options.signal.removeEventListener("abort", abort); };
      const settle = (code?: number | null) => { if (settled) return; settled = true; cleanup(); if (terminal) reject(terminal); else resolve({ code: code ?? -1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }); };
      const maybeSettle = () => { if (closed && (!terminal || treeKillDone)) settle(closeCode); };
      const killTree = () => { if (!child.pid) { treeKillDone = true; return; } if (process.platform === "win32") { void this.windowsTreeKiller(child.pid).then((confirmed) => { if (!confirmed) { terminal = processError("PROCESS_TREE_TERMINATION_FAILED", "Process tree termination could not be confirmed"); child.kill("SIGKILL"); } treeKillDone = true; maybeSettle(); }, () => { terminal = processError("PROCESS_TREE_TERMINATION_FAILED", "Process tree termination could not be confirmed"); child.kill("SIGKILL"); treeKillDone = true; maybeSettle(); }); } else { try { process.kill(-child.pid, "SIGKILL"); } catch { terminal = processError("PROCESS_TREE_TERMINATION_FAILED", "Process tree termination could not be confirmed"); child.kill("SIGKILL"); } } };
      const terminate = (error: AppError) => { if (terminal || settled) return; terminal = error; if (timer) clearTimeout(timer); options.signal.removeEventListener("abort", abort); killTree(); grace = setTimeout(() => { if (process.platform === "win32" && !treeKillDone) terminal = processError("PROCESS_TREE_TERMINATION_FAILED", "Process tree termination could not be confirmed"); if (process.platform !== "win32" && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } } else child.kill("SIGKILL"); settle(); }, 2_000); grace.unref(); };
      const abort = () => terminate(processError("PROCESS_ABORTED", "Process was cancelled")); const collect = (chunks: Buffer[]) => (chunk: Buffer) => { if (terminal || settled) return; bytes += chunk.length; if (bytes > maxOutputBytes) { terminate(processError("PROCESS_OUTPUT_LIMIT", "Process output exceeded its safety limit")); return; } chunks.push(Buffer.from(chunk)); };
      child.stdout.on("data", collect(stdout)); child.stderr.on("data", collect(stderr)); child.once("error", () => terminate(processError("PROCESS_START_FAILED", "External process could not be started"))); child.once("close", (code) => { closed = true; closeCode = code; maybeSettle(); }); options.signal.addEventListener("abort", abort, { once: true }); if (options.signal.aborted) { abort(); return; } timer = setTimeout(() => terminate(processError("PROCESS_TIMEOUT", "External process timed out", true)), timeoutMs); timer.unref();
    });
  }
}

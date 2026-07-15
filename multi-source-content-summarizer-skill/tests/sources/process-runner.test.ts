import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SafeProcessRunner, windowsTreeKillArgs, windowsTreeKillPath } from "../../src/sources/process-runner.js";

const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe("safe process runner termination", () => {
  it.skipIf(process.platform === "win32")("kills a child and its grandchild before returning a timeout error", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-tree-")); roots.push(root); const marker = path.join(root, "escaped.txt");
    const grandchild = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'escaped'),500);setInterval(()=>{},1000)`;
    const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});setInterval(()=>{},1000)`;
    await expect(new SafeProcessRunner().run(process.execPath, ["-e", parent], { signal: new AbortController().signal, timeoutMs: 150, maxOutputBytes: 1024 })).rejects.toMatchObject({ code: "PROCESS_TIMEOUT" });
    await new Promise((resolve) => setTimeout(resolve, 650)); expect(existsSync(marker)).toBe(false);
  });
  it("uses the controlled Windows whole-tree forced-kill arguments", () => { expect(windowsTreeKillArgs(1234)).toEqual(["/PID", "1234", "/T", "/F"]); });
  it("uses only a validated absolute SystemRoot taskkill path", () => { expect(windowsTreeKillPath({ SystemRoot: "C:\\Windows" })).toBe("C:\\Windows\\System32\\taskkill.exe"); expect(windowsTreeKillPath({ SystemRoot: "relative" })).toBeUndefined(); expect(windowsTreeKillPath({})).toBeUndefined(); });
  it.skipIf(process.platform !== "win32")("fails closed when Windows tree termination cannot be confirmed", async () => { const runner = new SafeProcessRunner(async () => false); await expect(runner.run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { signal: new AbortController().signal, timeoutMs: 100, maxOutputBytes: 1024 })).rejects.toMatchObject({ code: "PROCESS_TREE_TERMINATION_FAILED", retryable: false }); });
});

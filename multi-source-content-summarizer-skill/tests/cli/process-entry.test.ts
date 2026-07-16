import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];
const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const tsxCli = path.join(packageRoot, "node_modules", "tsx", "dist", "cli.mjs");
const cliEntry = path.join(packageRoot, "src", "cli.ts");

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function runInteractiveSetup(cwd: string, answers: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, "setup"], {
      cwd,
      env: { ...process.env, MSCS_TIMEOUT_MS: "1000" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let sent = 0;
    let prompts = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const nextPromptCount = (stdout.match(/: /g) ?? []).length;
      while (prompts < nextPromptCount && sent < answers.length) {
        child.stdin.write(`${answers[sent++]}\n`);
        prompts++;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("real CLI process entry", () => {
  it("runs setup without external credentials and then emits secret-safe doctor JSON", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-process-"));
    temporaryDirectories.push(directory);
    const setup = await runInteractiveSetup(directory, [
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "yes", "process-ai-key", "no", "no", "no", "no", "no",
    ]);

    expect(setup.code, setup.stderr).toBe(0);
    expect(existsSync(path.join(directory, "mscs.config.yaml"))).toBe(true);
    expect(readFileSync(path.join(directory, "mscs.config.yaml"), "utf8")).toContain("cacheRoot:");
    expect(readFileSync(path.join(directory, "mscs.config.yaml"), "utf8")).toContain("obsidian:");
    expect(readFileSync(path.join(directory, ".env"), "utf8")).toContain("AI_API_KEY");
    const secret = "must-not-appear";
    writeFileSync(path.join(directory, ".env"), `X_USER_ACCESS_TOKEN=${secret}\n`, "utf8");

    const doctor = spawnSync(process.execPath, [tsxCli, cliEntry, "doctor", "--json"], {
      cwd: directory,
      env: { ...process.env, MSCS_TIMEOUT_MS: "20" },
      encoding: "utf8",
      timeout: 30_000,
    });

    expect(doctor.status, `${doctor.stdout}\n${doctor.stderr}`).toBe(0);
    expect(() => JSON.parse(doctor.stdout)).not.toThrow();
    expect(JSON.parse(doctor.stdout)).toEqual(expect.arrayContaining([
      expect.objectContaining({ capability: "api:baidu", status: "disabled" }),
      expect.objectContaining({ capability: "api:x", status: "disabled" }),
      expect.objectContaining({ capability: "api:feishu", status: "disabled" }),
    ]));
    expect(doctor.stdout).not.toContain(secret);
    expect(doctor.stderr).toBe("");
  }, 40_000);
});

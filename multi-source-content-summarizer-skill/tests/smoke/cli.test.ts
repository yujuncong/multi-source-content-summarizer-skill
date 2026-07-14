import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, runMcpCli } from "../../src/cli-runtime.js";
import { ScriptedPromptIo } from "../../src/cli/prompts.js";

function captureIo() {
  const output: string[] = [];
  const errors: string[] = [];

  return {
    output,
    errors,
    io: {
      writeOutput: (message: string) => output.push(message),
      writeError: (message: string) => errors.push(message),
    },
  };
}

describe("CLI entrypoints", () => {
  it("maps npm binaries to dedicated built entrypoints", () => {
    const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

    expect(packageJson.bin).toEqual({
      mscs: "./dist/cli.js",
      "mscs-mcp": "./dist/mcp-cli.js",
    });
  });

  it("does not return the old scaffold response for doctor", async () => {
    const capture = captureIo();

    await expect(runCli(["doctor"], capture.io, { cwd: path.join(tmpdir(), "missing-mscs-config") })).resolves.toBe(1);
    expect(capture.output).toEqual([]);
    expect(capture.errors.join("\n")).not.toMatch(/scaffold/i);
  });

  it("rejects an unknown command with a clear error and usage", async () => {
    const capture = captureIo();

    await expect(runCli(["unknown"], capture.io)).resolves.toBe(1);
    expect(capture.errors.join("\n")).toContain('Unknown command "unknown".');
    expect(capture.errors.join("\n")).toContain("Usage: mscs <command>");
  });

  it("runs setup and separates non-secret YAML from gitignored environment secrets", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-cli-"));
    const secret = "x-process-secret";
    const prompt = new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "no", "yes", secret, "no", "no", "no",
    ]);
    const capture = captureIo();
    try {
      const exitCode = await runCli(["setup"], capture.io, {
        cwd: directory,
        promptIo: prompt,
        setupProbes: {
          async discoverModels() { return []; },
          async probeModel() { return { ok: true }; },
        },
      });

      expect(exitCode).toBe(0);
      prompt.assertExhausted();
      expect(readFileSync(path.join(directory, "mscs.config.yaml"), "utf8")).not.toContain(secret);
      expect(readFileSync(path.join(directory, ".env"), "utf8")).toContain(secret);
      expect([...capture.output, ...capture.errors].join("\n")).not.toContain(secret);
      expect(readFileSync(new URL("../../.gitignore", import.meta.url), "utf8")).toMatch(/^\.env$/m);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("backs up existing files, preserves unknown settings, writes atomically, and restricts .env", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-cli-existing-"));
    writeFileSync(path.join(directory, "mscs.config.yaml"), "customSetting: keep-me\n", "utf8");
    writeFileSync(path.join(directory, ".env"), "CUSTOM_VALUE=keep-me\nX_USER_ACCESS_TOKEN=old-secret\n", "utf8");
    const prompt = new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "no", "yes", "new-secret", "no", "no", "no",
    ]);
    try {
      await expect(runCli(["setup"], captureIo().io, {
        cwd: directory,
        promptIo: prompt,
        setupProbes: {
          async discoverModels() { return []; },
          async probeModel() { return { ok: true }; },
        },
      })).resolves.toBe(0);

      const files = readdirSync(directory);
      expect(files.filter((name) => name.startsWith("mscs.config.yaml.bak-"))).toHaveLength(1);
      expect(files.filter((name) => name.startsWith(".env.bak-"))).toHaveLength(1);
      expect(files.some((name) => name.includes(".tmp-"))).toBe(false);
      expect(readFileSync(path.join(directory, "mscs.config.yaml"), "utf8")).toContain("customSetting: keep-me");
      const env = readFileSync(path.join(directory, ".env"), "utf8");
      expect(env).toContain("CUSTOM_VALUE=keep-me");
      expect(env).toContain("new-secret");
      expect(env).not.toContain("old-secret");
      if (process.platform !== "win32") {
        expect(statSync(path.join(directory, ".env")).mode & 0o077).toBe(0);
      } else {
        expect(statSync(path.join(directory, ".env")).isFile()).toBe(true);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects non-finite and non-positive MSCS_TIMEOUT_MS without echoing environment secrets", async () => {
    for (const invalid of ["NaN", "Infinity", "0", "-1"]) {
      const capture = captureIo();
      const secret = "timeout-secret";
      await expect(runCli(["doctor"], capture.io, {
        environment: { MSCS_TIMEOUT_MS: invalid, AI_API_KEY: secret },
      })).resolves.toBe(1);
      expect(capture.errors.join("\n")).toMatch(/finite positive/i);
      expect([...capture.output, ...capture.errors].join("\n")).not.toContain(secret);
    }
  });

  it("fails clearly when the MCP transport is not implemented", () => {
    const capture = captureIo();

    expect(runMcpCli([], capture.io)).not.toBe(0);
    expect(capture.output).toEqual([]);
    expect(capture.errors.join("\n")).toContain("MCP transport is not implemented or configured.");
  });
});

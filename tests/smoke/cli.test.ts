import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli-runtime.js";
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
      "mscs-mcp": "./dist/bin/mcp.js",
      "mscs-worker": "./dist/bin/worker.js",
      "mscs-digest": "./dist/bin/digest.js",
    });
  });

  it("reports an unconfigured installation as disabled without failing", async () => {
    const capture = captureIo();

    await expect(runCli(["doctor", "--json"], capture.io, { cwd: path.join(tmpdir(), "missing-mscs-config") })).resolves.toBe(0);
    expect(JSON.parse(capture.output[0]!)).toEqual(expect.arrayContaining([expect.objectContaining({ status: "disabled" })]));
    expect(capture.errors).toEqual([]);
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
      "yes", secret, "no", "no", "no", "no", "no",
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
      expect(readFileSync(path.join(directory, "mscs.config.yaml"), "utf8")).toContain("processing:");
      expect(readFileSync(path.join(directory, ".env"), "utf8")).toContain(secret);
      expect([...capture.output, ...capture.errors].join("\n")).not.toContain(secret);
      expect(capture.output.join("\n")).toMatch(/unverified.*doctor.*before processing/i);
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
      "yes", "shared-ai", "no", "yes", "new-secret", "no", "no", "no",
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
        const backup = files.find((name) => name.startsWith(".env.bak-"))!;
        expect(statSync(path.join(directory, backup)).mode & 0o077).toBe(0);
      } else {
        expect(statSync(path.join(directory, ".env")).isFile()).toBe(true);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("git-ignores env backups and retains only the newest bounded set", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-cli-backups-"));
    writeFileSync(path.join(directory, ".env"), "CUSTOM=keep\n", "utf8");
    const makePrompt = (index: number) => new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "yes", `secret-${index}`, "no", "no", "no", "no", "no",
    ]);
    try {
      for (let index = 0; index < 6; index++) {
        await runCli(["setup"], captureIo().io, {
          cwd: directory,
          promptIo: makePrompt(index),
          setupProbes: {
            async discoverModels() { return []; },
            async probeModel() { return { ok: true }; },
          },
        });
      }
      expect(readdirSync(directory).filter((name) => name.startsWith(".env.bak-"))).toHaveLength(3);

      const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
      const ignored = spawnSync("git", ["check-ignore", ".env.bak-review"], {
        cwd: packageRoot,
        encoding: "utf8",
      });
      expect(ignored.status, ignored.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("writes the mandatory shared AI key into an existing zero-byte env file", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-cli-empty-env-"));
    writeFileSync(path.join(directory, ".env"), "", "utf8");
    const prompt = new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "yes", "shared-ai", "no", "no", "no", "no", "no",
    ]);
    try {
      await runCli(["setup"], captureIo().io, {
        cwd: directory,
        promptIo: prompt,
        setupProbes: {
          async discoverModels() { return []; },
          async probeModel() { return { ok: true }; },
        },
      });
      expect(readFileSync(path.join(directory, ".env"), "utf8")).toContain("AI_API_KEY=\"shared-ai\"");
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

  it.each(["mcp", "worker"])("keeps %s stdout clean and exits nonzero on async bootstrap errors", (entrypoint) => {
    const packageRoot = path.resolve(new URL("../..", import.meta.url).pathname.replace(/^\/(?:([A-Za-z]:))/, "$1").replace(/%20/g, " "));
    const environment = { ...process.env }; delete environment.MSCS_RUNTIME_MODULE;
    const result = spawnSync(process.execPath, ["--import", "tsx", `src/bin/${entrypoint}.ts`], { cwd: packageRoot, env: environment, encoding: "utf8" });
    expect(result.status).toBe(1); expect(result.stdout).toBe(""); expect(result.stderr).not.toBe("");
  }, 30_000);

  it.each(["mcp", "worker"])("rejects a relative %s runtime bootstrap path without importing it", (entrypoint) => {
    const packageRoot = path.resolve(new URL("../..", import.meta.url).pathname.replace(/^\/(?:([A-Za-z]:))/, "$1").replace(/%20/g, " "));
    const result = spawnSync(process.execPath, ["--import", "tsx", `src/bin/${entrypoint}.ts`], { cwd: packageRoot, env: { ...process.env, MSCS_RUNTIME_MODULE: "untrusted-relative.js" }, encoding: "utf8" });
    expect(result.status).toBe(1); expect(result.stdout).toBe(""); expect(result.stderr).not.toContain("untrusted-relative.js");
  }, 30_000);
});

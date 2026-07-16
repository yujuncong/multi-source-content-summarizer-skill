import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { trustedRuntimeModuleUrl } from "../../src/bin/runtime-module.js";
import { analyzeFramesWithProvider } from "../../src/runtime/default.js";

describe("turnkey runtime", () => {
  it("sends timestamp-named frame copies through the configured vision provider", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-vision-")); const first = path.join(root, "scene-a.jpg"); const second = path.join(root, "scene-b.jpg"); writeFileSync(first, "a"); writeFileSync(second, "b"); let received = "";
    const result = await analyzeFramesWithProvider([first, second], root, { async analyze({ targetDir }) { received = targetDir; return readdirSync(targetDir).sort().map((name) => ({ timestampMs: Number.parseInt(name), path: path.join(targetDir, name), score: 1, ocrText: name, reason: ["vision"] })); } }, new AbortController().signal);

    expect(readdirSync(received).sort()).toEqual(["0.jpg", "5000.jpg"]); expect(result.frames.map((frame) => frame.timestampMs)).toEqual([0, 5_000]); expect(result.files).toEqual(result.frames.map((frame) => frame.path));
  });

  it("uses the bundled runtime when MSCS_RUNTIME_MODULE is not set", async () => {
    const url = await trustedRuntimeModuleUrl(undefined);

    expect(fileURLToPath(url)).toMatch(/[\\/]src[\\/]runtime[\\/]default\.(?:ts|js)$/);
    await expect(import(url)).resolves.toHaveProperty("createMscsRuntime");
  });

  it("constructs the bundled service and worker from a setup-compatible local config without contacting external services", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-"));
    const cacheRoot = path.join(root, "cache");
    const vaultPath = path.join(root, "vault");
    mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [
      `cacheRoot: ${JSON.stringify(cacheRoot)}`,
      "obsidian:",
      `  vaultPath: ${JSON.stringify(vaultPath)}`,
      "models:",
      "  transcription: { provider: openai, model: transcription-test }",
      "  vision: { provider: openai, model: vision-test }",
      "  summary: { provider: openai, model: summary-test }",
      "connectors:",
      "  baidu: { enabled: false }",
      "  x: { enabled: false }",
      "  bilibili: { enabled: false }",
      "  obsidian: { enabled: true }",
      "  feishu: { enabled: false }",
      "",
    ].join("\n"));

    const { createMscsRuntime } = await import("../../src/runtime/default.js");
    const runtime = await createMscsRuntime({ cwd: root, environment: {} });

    expect(runtime.service).toBeDefined();
    expect(runtime.worker).toBeDefined();
    expect(runtime.digest).toBeUndefined();
    runtime.close();
  });
});

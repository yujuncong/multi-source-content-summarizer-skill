import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../../src/config/load.js";

const validConfig = {
  cacheRoot: "C:/mscs/cache",
  obsidian: { vaultPath: "C:/notes/vault" },
  models: {
    transcription: { model: "whisper-1" },
    vision: { model: "gpt-4.1-mini" },
    summary: { model: "gpt-4.1" },
  },
};

describe("parseConfig", () => {
  it("rejects cache paths that contain the vault", () => {
    expect(() =>
      parseConfig({ cacheRoot: "C:/vault/cache", obsidian: { vaultPath: "C:/vault" } }),
    ).toThrow(/cacheRoot must be outside/i);
  });

  it("rejects a vault nested inside the cache using case-insensitive Windows paths", () => {
    expect(() =>
      parseConfig({
        ...validConfig,
        cacheRoot: "C:\\MSCS\\data",
        obsidian: { vaultPath: "c:/mscs/data/Vault" },
      }),
    ).toThrow(/cacheRoot must be outside/i);
  });

  it("rejects equal cache and vault paths", () => {
    expect(() =>
      parseConfig({ ...validConfig, cacheRoot: "C:/notes/vault/." }),
    ).toThrow(/cacheRoot must be outside/i);
  });

  it("requires separate transcription, vision, and summary models", () => {
    expect(() =>
      parseConfig({
        ...validConfig,
        models: { transcription: { model: "whisper-1" } },
      }),
    ).toThrow(/vision|summary/i);
  });
});

describe("loadConfig", () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("parses YAML and attaches environment secrets without serializing them", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-config-"));
    temporaryDirectories.push(directory);
    const configPath = path.join(directory, "config.yaml");
    writeFileSync(
      configPath,
      [
        "cacheRoot: C:/mscs/cache",
        "obsidian:",
        "  vaultPath: C:/notes/vault",
        "models:",
        "  transcription:",
        "    model: whisper-1",
        "  vision:",
        "    model: gpt-4.1-mini",
        "  summary:",
        "    model: gpt-4.1",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig(configPath, { OPENAI_API_KEY: "sk-test-secret" });

    expect(config.models.transcription.model).toBe("whisper-1");
    expect(config.secrets.openaiApiKey).toBe("sk-test-secret");
    expect(JSON.stringify(config)).not.toContain("sk-test-secret");
  });
});

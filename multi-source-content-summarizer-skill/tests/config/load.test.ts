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
  it("defaults to bounded visual retrieval alongside built-in document and transcription processing", () => {
    expect(parseConfig(validConfig).processing).toMatchObject({
      documents: {
        provider: "builtin",
        complexLayoutFallback: "disabled",
        imageOcr: "optional",
      },
      transcription: { wordTimestamps: "optional", diarization: "disabled" },
      visualRetrieval: {
        autoEnabled: true,
        maxEntries: 200,
        maxResults: 12,
        intentTerms: expect.arrayContaining(["chart", "界面"]),
      },
    });
  });

  it("rejects visual retrieval result limits that exceed the bounded index", () => {
    expect(() => parseConfig({
      ...validConfig,
      processing: { visualRetrieval: { maxEntries: 4, maxResults: 5 } },
    })).toThrow(/maxResults.*maxEntries/i);
  });

  it("rejects unknown external processing providers", () => {
    expect(() => parseConfig({
      ...validConfig,
      processing: {
        documents: { provider: "docling" },
        transcription: { diarization: "whisperx" },
      },
    })).toThrow(/provider|diarization|invalid/i);
  });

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

  it("rejects an extended-length Windows cache path nested inside the vault", () => {
    expect(() =>
      parseConfig({
        ...validConfig,
        cacheRoot: "\\\\?\\C:\\Vault\\cache",
        obsidian: { vaultPath: "c:/vault" },
      }),
    ).toThrow(/cacheRoot must be outside/i);
  });

  it("rejects an extended-length Windows vault path nested inside the cache", () => {
    expect(() =>
      parseConfig({
        ...validConfig,
        cacheRoot: "c:/vault",
        obsidian: { vaultPath: "\\\\?\\C:\\VAULT\\notes" },
      }),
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

  it("supports independent provider endpoints and secret keys for every capability", () => {
    const config = parseConfig({ ...validConfig, models: {
      transcription: { provider: "openai", model: "speech" },
      vision: { provider: "openai-compatible", baseUrl: "https://vision.test/v1", model: "vision" },
      summary: { provider: "openai-compatible", baseUrl: "https://summary.test/v1", model: "summary" },
    } }, { TRANSCRIPTION_API_KEY: "t-secret", VISION_API_KEY: "v-secret", SUMMARY_API_KEY: "s-secret" });
    expect(config.models.vision.baseUrl).toBe("https://vision.test/v1");
    expect(config.secrets.aiApiKeys).toEqual({ transcription: "t-secret", vision: "v-secret", summary: "s-secret" });
    expect(JSON.stringify(config)).not.toMatch(/t-secret|v-secret|s-secret/);
  });

  it("loads Feishu target/schedule without serializing the app secret", () => {
    const config = parseConfig({ ...validConfig, connectors: { feishu: { enabled: true, authMode: "app-bot", appId: "cli_a", targetType: "chat_id", targetId: "oc_a", schedule: "0 10 * * *", timezone: "Asia/Shanghai" } } }, { FEISHU_APP_SECRET: "feishu-secret" });
    expect(config.connectors?.feishu).toMatchObject({ targetId: "oc_a", schedule: "0 10 * * *", timezone: "Asia/Shanghai" }); expect(config.secrets.feishuAppSecret).toBe("feishu-secret"); expect(JSON.stringify(config)).not.toContain("feishu-secret");
  });

  it("requires complete mode-specific Feishu configuration and bot secret", () => {
    const base = { ...validConfig, connectors: { feishu: { enabled: true, authMode: "app-bot", targetType: "chat_id", targetId: "oc_a", schedule: "0 10 * * *", timezone: "Asia/Shanghai" } } };
    expect(() => parseConfig(base, { FEISHU_APP_SECRET: "secret" })).toThrow(/appId/i);
    expect(() => parseConfig({ ...validConfig, connectors: { feishu: { enabled: true, authMode: "app-bot", appId: "cli_a", targetType: "chat_id", targetId: "oc_a" } } }, {})).toThrow(/FEISHU_APP_SECRET/i);
    expect(() => parseConfig({ ...validConfig, connectors: { feishu: { enabled: true, authMode: "lark-cli-user", targetType: "open_id", targetId: "ou_a", appId: "must-not-be-used" } } })).toThrow(/appId/i);
  });
});

describe("loadConfig", () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("parses YAML and attaches provider configuration and secrets without serializing them", () => {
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

    const config = loadConfig(configPath, {
      AI_PROVIDER: "  openai-compatible  ",
      AI_API_KEY: "neutral-secret",
      OPENAI_COMPATIBLE_BASE_URL: "https://models.example.test/v1",
    });

    expect(config.models.transcription.model).toBe("whisper-1");
    expect(config.ai).toEqual({
      provider: "openai-compatible",
      baseUrl: "https://models.example.test/v1",
    });
    expect(config.secrets.aiApiKey).toBe("neutral-secret");
    expect(JSON.stringify(config)).not.toContain("neutral-secret");
  });

  it("prefers AI_API_KEY over the legacy OPENAI_API_KEY", () => {
    const config = parseConfig(validConfig, {
      AI_API_KEY: "preferred-secret",
      OPENAI_API_KEY: "legacy-secret",
    });

    expect(config.secrets.aiApiKey).toBe("preferred-secret");
    expect(JSON.stringify(config)).not.toMatch(/preferred-secret|legacy-secret/);
  });

  it("uses OPENAI_API_KEY only as a compatibility fallback", () => {
    const config = parseConfig(validConfig, { OPENAI_API_KEY: "legacy-secret" });

    expect(config.secrets.aiApiKey).toBe("legacy-secret");
  });

  it("rejects an empty AI_PROVIDER after trimming", () => {
    expect(() => parseConfig(validConfig, { AI_PROVIDER: "   " })).toThrow(/provider/i);
  });

  it("rejects an unsupported AI_PROVIDER", () => {
    expect(() => parseConfig(validConfig, { AI_PROVIDER: "other-provider" })).toThrow(/provider/i);
  });

  it("rejects an invalid OPENAI_COMPATIBLE_BASE_URL", () => {
    expect(() =>
      parseConfig(validConfig, {
        AI_PROVIDER: "openai-compatible",
        OPENAI_COMPATIBLE_BASE_URL: "not a url",
      }),
    ).toThrow(/url/i);
  });

  it("requires a base URL for the openai-compatible provider", () => {
    expect(() => parseConfig(validConfig, { AI_PROVIDER: "openai-compatible" })).toThrow(/baseUrl/i);
  });
});

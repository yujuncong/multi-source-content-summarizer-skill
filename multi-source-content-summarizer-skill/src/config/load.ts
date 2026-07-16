import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { appConfigSchema, type AppConfig, type AppSecrets } from "./schema.js";

const pathFieldsSchema = z.object({
  cacheRoot: z.string().trim().min(1),
  obsidian: z.object({ vaultPath: z.string().trim().min(1) }),
});

type Environment = Readonly<Record<string, string | undefined>>;

function comparablePath(value: string): { value: string; api: typeof path.win32 | typeof path } {
  const isWindowsPath = /^(?:\\\\\?\\)?[a-zA-Z]:[\\/]/.test(value);
  const api = isWindowsPath ? path.win32 : path;
  const withoutExtendedPrefix = isWindowsPath ? value.replace(/^\\\\\?\\/, "") : value;
  const resolved = isWindowsPath ? api.resolve(withoutExtendedPrefix) : path.resolve(value);
  return { value: isWindowsPath ? resolved.toLowerCase() : resolved, api };
}

function isEqualOrNested(candidate: string, parent: string): boolean {
  const normalizedCandidate = comparablePath(candidate);
  const normalizedParent = comparablePath(parent);
  if (normalizedCandidate.api !== normalizedParent.api) return false;
  const relative = normalizedCandidate.api.relative(normalizedParent.value, normalizedCandidate.value);
  return relative === "" || (!relative.startsWith("..") && !normalizedCandidate.api.isAbsolute(relative));
}

function assertSeparateRoots(cacheRoot: string, vaultPath: string): void {
  if (isEqualOrNested(cacheRoot, vaultPath) || isEqualOrNested(vaultPath, cacheRoot)) {
    throw new Error("cacheRoot must be outside the Obsidian vault and neither path may contain the other");
  }
}

function readSecrets(environment: Environment): Readonly<AppSecrets> {
  const aiApiKey = environment.AI_API_KEY || environment.OPENAI_API_KEY;
  return Object.freeze({
    ...(aiApiKey ? { aiApiKey } : {}),
    aiApiKeys: Object.freeze({
      ...(environment.TRANSCRIPTION_API_KEY || aiApiKey ? { transcription: environment.TRANSCRIPTION_API_KEY || aiApiKey } : {}),
      ...(environment.VISION_API_KEY || aiApiKey ? { vision: environment.VISION_API_KEY || aiApiKey } : {}),
      ...(environment.SUMMARY_API_KEY || aiApiKey ? { summary: environment.SUMMARY_API_KEY || aiApiKey } : {}),
    }),
    ...(environment.FEISHU_APP_SECRET ? { feishuAppSecret: environment.FEISHU_APP_SECRET } : {}),
  });
}

export function parseConfig(input: unknown, environment: Environment = process.env): AppConfig {
  const pathFields = pathFieldsSchema.parse(input);
  assertSeparateRoots(pathFields.cacheRoot, pathFields.obsidian.vaultPath);

  const rawConfig = input as Record<string, unknown>;
  const rawAi =
    rawConfig.ai !== null && typeof rawConfig.ai === "object" && !Array.isArray(rawConfig.ai)
      ? (rawConfig.ai as Record<string, unknown>)
      : {};
  const mergedAi = {
    ...rawAi,
    ...(environment.AI_PROVIDER !== undefined ? { provider: environment.AI_PROVIDER } : {}),
    ...(environment.OPENAI_COMPATIBLE_BASE_URL !== undefined
      ? { baseUrl: environment.OPENAI_COMPATIBLE_BASE_URL }
      : {}),
  };
  const mergedInput = {
    ...rawConfig,
    models: Object.fromEntries(Object.entries((rawConfig.models ?? {}) as Record<string, unknown>).map(([capability, raw]) => {
      const selection = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const providerValue = selection.provider ?? mergedAi.provider ?? "openai";
      const provider = typeof providerValue === "string" ? providerValue.trim() : providerValue;
      const baseUrlValue = selection.baseUrl ?? (provider === "openai-compatible" ? mergedAi.baseUrl : undefined);
      const baseUrl = typeof baseUrlValue === "string" ? baseUrlValue.trim() : baseUrlValue;
      return [capability, { ...selection, provider, ...(baseUrl ? { baseUrl } : {}) }];
    })),
    ...(Object.keys(mergedAi).length > 0 ? { ai: mergedAi } : {}),
  };
  const parsed = appConfigSchema.parse(mergedInput);
  if (parsed.connectors?.feishu?.enabled && parsed.connectors.feishu.authMode === "app-bot" && !environment.FEISHU_APP_SECRET) throw new Error("FEISHU_APP_SECRET is required for enabled app-bot delivery");
  const config = {
    ...parsed,
    cacheRoot: path.resolve(parsed.cacheRoot),
    obsidian: { vaultPath: path.resolve(parsed.obsidian.vaultPath) },
    ai: Object.freeze(parsed.ai ?? {}),
  } as AppConfig;

  Object.defineProperty(config, "secrets", {
    value: readSecrets(environment),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return config;
}

export function loadConfig(configPath: string, environment: Environment = process.env): AppConfig {
  const yaml = readFileSync(configPath, "utf8");
  return parseConfig(parseYaml(yaml), environment);
}

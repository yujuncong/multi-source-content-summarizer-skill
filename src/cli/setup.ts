import { askRequired, askYesNo, type PromptIo, type PromptOptions } from "./prompts.js";

export type ModelCapability = "transcription" | "vision" | "summary";
export type ModelProvider = "openai" | "openai-compatible";

export interface ModelSelection {
  provider: ModelProvider;
  model: string;
  baseUrl?: string;
}

export interface ProbeResult {
  ok: boolean;
  message?: string;
}

export interface SetupProbes {
  discoverModels(
    provider: ModelProvider,
    baseUrl: string | undefined,
    capability: ModelCapability,
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
  probeModel(selection: ModelSelection, capability: ModelCapability, signal?: AbortSignal): Promise<ProbeResult>;
}

export interface SetupResult {
  models: Record<ModelCapability, ModelSelection>;
  connectors: {
    baidu: { enabled: boolean; clientId?: string; redirectUri?: string };
    x: { enabled: boolean; authMode?: "oauth2-pkce-user" };
    bilibili: { enabled: boolean; authMode?: "cookie" };
    obsidian: { enabled: boolean; vaultPath?: string };
    feishu: { enabled: boolean; appId?: string; authMode?: "app-bot" };
  };
  readonly secrets: Readonly<Record<string, string>>;
}

async function selectModel(
  io: PromptIo,
  probes: SetupProbes,
  capability: ModelCapability,
  options: PromptOptions,
): Promise<ModelSelection> {
  const providerAnswer = await askRequired(
    io,
    `${capability} provider (openai or openai-compatible)`, options,
  );
  if (providerAnswer !== "openai" && providerAnswer !== "openai-compatible") {
    throw new Error(`Unsupported ${capability} provider`);
  }
  const provider = providerAnswer as ModelProvider;
  const baseUrl =
    provider === "openai-compatible"
      ? await askRequired(io, `${capability} provider HTTPS base URL`, options)
      : undefined;
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error(`${capability} base URL must use HTTPS and contain no userinfo, query, or fragment`);
    }
  }

  let discovered: readonly string[] = [];
  if (await askYesNo(io, `Discover ${capability} models from this provider?`, options)) {
    try {
      const raw = await probes.discoverModels(provider, baseUrl, capability, options.signal);
      discovered = [...new Set(raw.filter(isSafeModelId))].slice(0, 100);
    } catch {
      discovered = [];
    }
  }
  const choices = discovered.length > 0 ? `; discovered: ${discovered.slice(0, 20).join(", ")}` : "";
  const model = await askRequired(io, `${capability} model ID (manual IDs are allowed${choices})`, options);
  if (!isSafeModelId(model)) throw new Error(`${capability} model ID contains unsafe characters or is too long`);
  const selection = { provider, ...(baseUrl ? { baseUrl } : {}), model };
  const probe = await probes.probeModel(selection, capability, options.signal);
  if (!probe.ok) throw new Error(`${capability} model did not pass its required modality probe`);
  return selection;
}

function isSafeModelId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value);
}

export async function runSetup(
  io: PromptIo,
  probes: SetupProbes,
  options: PromptOptions = {},
): Promise<SetupResult> {
  const models = {
    transcription: await selectModel(io, probes, "transcription", options),
    vision: await selectModel(io, probes, "vision", options),
    summary: await selectModel(io, probes, "summary", options),
  };
  const secrets: Record<string, string> = {};

  const baiduEnabled = await askYesNo(io, "Enable Baidu OAuth connector?", options);
  const baidu = baiduEnabled
    ? {
        enabled: true,
        clientId: await askRequired(io, "Baidu OAuth client ID", options),
        redirectUri: await (async () => {
          secrets.baiduClientSecret = await askRequired(
            io,
            "Baidu client secret (stored in environment only)", options,
          );
          return askRequired(io, "Baidu OAuth redirect URI", options);
        })(),
      }
    : { enabled: false };

  const xEnabled = await askYesNo(io, "Enable X OAuth 2.0 PKCE user-context read-only connector?", options);
  if (xEnabled) {
    secrets.xUserAccessToken = await askRequired(io, "X OAuth 2.0 PKCE user access token (stored in environment only)", options);
  }
  const x = xEnabled ? { enabled: true, authMode: "oauth2-pkce-user" as const } : { enabled: false };

  const bilibiliEnabled = await askYesNo(io, "Enable Bilibili authenticated mode?", options);
  if (bilibiliEnabled) {
    secrets.bilibiliCookie = await askRequired(io, "Bilibili cookie (stored in environment only)", options);
  }
  const bilibili = bilibiliEnabled
    ? { enabled: true, authMode: "cookie" as const }
    : { enabled: false };

  const obsidianEnabled = await askYesNo(io, "Enable Obsidian publishing?", options);
  const obsidian = obsidianEnabled
    ? { enabled: true, vaultPath: await askRequired(io, "Authorized Obsidian vault path", options) }
    : { enabled: false };

  const feishuEnabled = await askYesNo(io, "Enable Feishu app-bot publishing?", options);
  const feishu = feishuEnabled
    ? {
        enabled: true,
        appId: await askRequired(io, "Feishu app ID", options),
        authMode: "app-bot" as const,
      }
    : { enabled: false };
  if (feishuEnabled) {
    secrets.feishuAppSecret = await askRequired(io, "Feishu app secret (stored in environment only)", options);
  }

  const result = { models, connectors: { baidu, x, bilibili, obsidian, feishu } } as SetupResult;
  Object.defineProperty(result, "secrets", {
    value: Object.freeze(secrets),
    enumerable: false,
    writable: false,
  });
  return result;
}

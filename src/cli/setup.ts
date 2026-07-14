import { askRequired, askYesNo, type PromptIo } from "./prompts.js";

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
  ): Promise<readonly string[]>;
  probeModel(selection: ModelSelection, capability: ModelCapability): Promise<ProbeResult>;
}

export interface SetupResult {
  models: Record<ModelCapability, ModelSelection>;
  connectors: {
    baidu: { enabled: boolean; clientId?: string; redirectUri?: string };
    x: { enabled: boolean; authMode?: "bearer" };
    bilibili: { enabled: boolean; authMode?: "cookie" };
    obsidian: { enabled: boolean; vaultPath?: string };
    feishu: { enabled: boolean; appId?: string; authMode?: "app" };
  };
  readonly secrets: Readonly<Record<string, string>>;
}

async function selectModel(
  io: PromptIo,
  probes: SetupProbes,
  capability: ModelCapability,
): Promise<ModelSelection> {
  const providerAnswer = await askRequired(
    io,
    `${capability} provider (openai or openai-compatible)`,
  );
  if (providerAnswer !== "openai" && providerAnswer !== "openai-compatible") {
    throw new Error(`Unsupported ${capability} provider`);
  }
  const provider = providerAnswer as ModelProvider;
  const baseUrl =
    provider === "openai-compatible"
      ? await askRequired(io, `${capability} provider HTTPS base URL`)
      : undefined;
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:") throw new Error(`${capability} base URL must use HTTPS`);
  }

  let discovered: readonly string[] = [];
  if (await askYesNo(io, `Discover ${capability} models from this provider?`)) {
    try {
      discovered = await probes.discoverModels(provider, baseUrl, capability);
    } catch {
      discovered = [];
    }
  }
  const choices = discovered.length > 0 ? `; discovered: ${discovered.join(", ")}` : "";
  const model = await askRequired(io, `${capability} model ID (manual IDs are allowed${choices})`);
  const selection = { provider, ...(baseUrl ? { baseUrl } : {}), model };
  const probe = await probes.probeModel(selection, capability);
  if (!probe.ok) throw new Error(`${capability} model did not pass its required modality probe`);
  return selection;
}

export async function runSetup(io: PromptIo, probes: SetupProbes): Promise<SetupResult> {
  const models = {
    transcription: await selectModel(io, probes, "transcription"),
    vision: await selectModel(io, probes, "vision"),
    summary: await selectModel(io, probes, "summary"),
  };
  const secrets: Record<string, string> = {};

  const baiduEnabled = await askYesNo(io, "Enable Baidu OAuth connector?");
  const baidu = baiduEnabled
    ? {
        enabled: true,
        clientId: await askRequired(io, "Baidu OAuth client ID"),
        redirectUri: await (async () => {
          secrets.baiduClientSecret = await askRequired(
            io,
            "Baidu client secret (stored in environment only)",
          );
          return askRequired(io, "Baidu OAuth redirect URI");
        })(),
      }
    : { enabled: false };

  const xEnabled = await askYesNo(io, "Enable X read-only API connector?");
  if (xEnabled) {
    secrets.xBearerToken = await askRequired(io, "X bearer token (stored in environment only)");
  }
  const x = xEnabled ? { enabled: true, authMode: "bearer" as const } : { enabled: false };

  const bilibiliEnabled = await askYesNo(io, "Enable Bilibili authenticated mode?");
  if (bilibiliEnabled) {
    secrets.bilibiliCookie = await askRequired(io, "Bilibili cookie (stored in environment only)");
  }
  const bilibili = bilibiliEnabled
    ? { enabled: true, authMode: "cookie" as const }
    : { enabled: false };

  const obsidianEnabled = await askYesNo(io, "Enable Obsidian publishing?");
  const obsidian = obsidianEnabled
    ? { enabled: true, vaultPath: await askRequired(io, "Authorized Obsidian vault path") }
    : { enabled: false };

  const feishuEnabled = await askYesNo(io, "Enable Feishu publishing?");
  const feishu = feishuEnabled
    ? {
        enabled: true,
        appId: await askRequired(io, "Feishu app ID"),
        authMode: "app" as const,
      }
    : { enabled: false };
  if (feishuEnabled) {
    secrets.feishuAppSecret = await askRequired(io, "Feishu app secret (stored in environment only)");
  }

  const result = { models, connectors: { baidu, x, bilibili, obsidian, feishu } } as SetupResult;
  Object.defineProperty(result, "secrets", {
    value: Object.freeze(secrets),
    enumerable: false,
    writable: false,
  });
  return result;
}

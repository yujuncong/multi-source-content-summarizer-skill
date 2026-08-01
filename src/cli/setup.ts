import { askRequired, askSecretRequired, askYesNo, type PromptIo, type PromptOptions } from "./prompts.js";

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
  processing: {
    documents: { provider: "builtin"; complexLayoutFallback: "disabled"; imageOcr: "optional" };
    transcription: { wordTimestamps: "optional"; diarization: "disabled" };
  };
  connectors: {
    baidu: { enabled: boolean; authMode?: "oauth2-access-token" };
    x: { enabled: boolean; authMode?: "oauth2-pkce-user" };
    bilibili: { enabled: boolean };
    obsidian: { enabled: boolean; vaultPath?: string };
    feishu: { enabled: boolean; appId?: string; authMode?: "app-bot" | "lark-cli-user"; targetType?: "chat_id" | "open_id"; targetId?: string; schedule?: "0 10 * * *"; timezone?: "Asia/Shanghai" };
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
  await io.inform?.("Docling and WhisperX are unavailable under the current security policy. Setup will use built-in document parsing, optional Tesseract OCR, and optional provider-native word timestamps; blocked binaries will not be installed.");
  const secrets: Record<string, string> = {};
  const sharedAiKey = await askYesNo(io, "Use one shared API key for transcription, vision, and summary?", options);
  if (sharedAiKey) secrets.aiApiKey = await askSecretRequired(io, "Shared AI API key (stored in environment only)", options);
  else {
    secrets.transcriptionApiKey = await askSecretRequired(io, "Transcription API key (stored in environment only)", options);
    secrets.visionApiKey = await askSecretRequired(io, "Vision API key (stored in environment only)", options);
    secrets.summaryApiKey = await askSecretRequired(io, "Summary API key (stored in environment only)", options);
  }

  const baiduEnabled = await askYesNo(io, "Enable Baidu OAuth connector?", options);
  if (baiduEnabled) {
    secrets.baiduAccessToken = await askSecretRequired(
      io,
      "Baidu OAuth access token from the completed authorization-code flow (stored in environment only)",
      options,
    );
  }
  const baidu = baiduEnabled
    ? { enabled: true, authMode: "oauth2-access-token" as const }
    : { enabled: false };

  const xEnabled = await askYesNo(io, "Enable X OAuth 2.0 PKCE user-context read-only connector?", options);
  if (xEnabled) {
    secrets.xUserAccessToken = await askSecretRequired(io, "X OAuth 2.0 PKCE user access token (stored in environment only)", options);
  }
  const x = xEnabled ? { enabled: true, authMode: "oauth2-pkce-user" as const } : { enabled: false };

  const bilibiliEnabled = await askYesNo(io, "Enable public Bilibili connector?", options);
  const bilibili = { enabled: bilibiliEnabled };

  const obsidianEnabled = await askYesNo(io, "Enable Obsidian publishing?", options);
  const obsidian = obsidianEnabled
    ? { enabled: true, vaultPath: await askRequired(io, "Authorized Obsidian vault path", options) }
    : { enabled: false };

  const feishuEnabled = await askYesNo(io, "Enable Feishu app-bot publishing?", options);
  const feishuMode = feishuEnabled ? await askRequired(io, "Feishu delivery mode (app-bot or lark-cli-user)", options) : undefined;
  if (feishuMode !== undefined && feishuMode !== "app-bot" && feishuMode !== "lark-cli-user") throw new Error("Unsupported Feishu delivery mode");
  const appId = feishuMode === "app-bot" ? await askRequired(io, "Feishu app ID (bot scopes: im:message:send_as_bot and im:resource)", options) : undefined;
  if (feishuEnabled) {
    if (feishuMode === "app-bot") secrets.feishuAppSecret = await askSecretRequired(io, "Feishu app secret (stored in environment only)", options);
  }
  if (feishuMode === "lark-cli-user") await askRequired(io, "Confirm `lark-cli auth status --verify` passed with im:message and im:message.send_as_user (type verified)", options).then((value) => { if (value !== "verified") throw new Error("lark-cli user authentication was not verified"); });
  const targetType = feishuEnabled ? await askRequired(io, "Feishu receive ID type (chat_id or open_id)", options) : undefined;
  if (targetType !== undefined && targetType !== "chat_id" && targetType !== "open_id") throw new Error("Unsupported Feishu target type");
  const targetId = feishuEnabled ? await askRequired(io, "Feishu chat_id or open_id target", options) : undefined;
  const feishu = feishuEnabled ? { enabled: true, authMode: feishuMode as "app-bot" | "lark-cli-user", ...(appId ? { appId } : {}), targetType: targetType as "chat_id" | "open_id", targetId, schedule: "0 10 * * *" as const, timezone: "Asia/Shanghai" as const } : { enabled: false };

  const result = {
    models,
    processing: {
      documents: { provider: "builtin", complexLayoutFallback: "disabled", imageOcr: "optional" },
      transcription: { wordTimestamps: "optional", diarization: "disabled" },
    },
    connectors: { baidu, x, bilibili, obsidian, feishu },
  } as SetupResult;
  Object.defineProperty(result, "secrets", {
    value: Object.freeze(secrets),
    enumerable: false,
    writable: false,
  });
  return result;
}

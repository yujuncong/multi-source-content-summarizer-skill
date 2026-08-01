import { execFile as nodeExecFile } from "node:child_process";
import * as nodeFs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { withAbortTimeout } from "./prompts.js";
import type { ModelCapability, ModelSelection, ProbeResult } from "./setup.js";

const execFile = promisify(nodeExecFile);

export type CapabilityStatus = "available" | "warning" | "failed" | "disabled";

export interface CapabilityEntry {
  capability: string;
  enabled: boolean;
  ok: boolean;
  verified: boolean;
  status: CapabilityStatus;
  message: string;
  remediationUrl?: string;
}

export type CapabilityReport = CapabilityEntry[];
type ConnectorName = "baidu" | "x" | "bilibili" | "obsidian" | "feishu";

export interface DoctorConfig {
  models: Record<ModelCapability, ModelSelection | { model: string }>;
  processing?: {
    documents: { provider: "builtin"; complexLayoutFallback: "disabled"; imageOcr: "disabled" | "optional" };
    transcription: { wordTimestamps: "disabled" | "optional"; diarization: "disabled" };
    visualRetrieval?: { autoEnabled: boolean; maxEntries: number; maxResults: number; intentTerms: readonly string[] };
  };
  connectors?: Partial<Record<ConnectorName, { enabled: boolean; [key: string]: unknown }>>;
  obsidian?: { vaultPath: string };
  ai?: { provider?: "openai" | "openai-compatible"; baseUrl?: string };
  readonly secrets?: Readonly<Record<string, string | undefined>>;
}

export interface ApiProbeRequest {
  service: "x" | "baidu";
  url: string;
  method: "GET";
  headers?: Readonly<Record<string, string>>;
}

export interface DoctorProbeResult extends ProbeResult {
  verified?: boolean;
}

export interface DoctorProbes {
  binary(binary: string, args: readonly string[], options: { shell: false }, signal?: AbortSignal): Promise<DoctorProbeResult>;
  model(
    selection: ModelSelection,
    capability: ModelCapability,
    authentication?: { bearerToken?: string },
    signal?: AbortSignal,
  ): Promise<DoctorProbeResult>;
  api(request: ApiProbeRequest, signal?: AbortSignal): Promise<DoctorProbeResult>;
  feishuAppBot(appId: string, appSecret: string, signal?: AbortSignal): Promise<DoctorProbeResult>;
  vault(vaultPath: string, healthFolder: ".mscs-health"): Promise<DoctorProbeResult>;
}

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { shell: false; signal?: AbortSignal },
) => Promise<{ stdout?: string }>;

type FsDependencies = Pick<
  typeof nodeFs,
  "lstat" | "realpath" | "mkdir" | "writeFile" | "unlink" | "rmdir"
>;

export interface SystemProbeDependencies {
  execFile?: ExecFile;
  fetch?: typeof globalThis.fetch;
  fs?: Partial<FsDependencies>;
  timeoutMs?: number;
}

function isInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function createSystemDoctorProbes(dependencies: SystemProbeDependencies = {}): DoctorProbes {
  const runExec = dependencies.execFile ?? (execFile as ExecFile);
  const runFetch = dependencies.fetch ?? globalThis.fetch;
  const fs: FsDependencies = { ...nodeFs, ...dependencies.fs };
  const timeoutMs = dependencies.timeoutMs ?? 10_000;

  const fetchOnce = (input: string | URL, init: RequestInit, parentSignal?: AbortSignal) =>
    withAbortTimeout(
      (signal) => runFetch(input, { ...init, signal, redirect: "error" }),
      { signal: parentSignal, timeoutMs },
    );

  return {
    async binary(binary, args, options, parentSignal) {
      try {
        await withAbortTimeout(
          (signal) => runExec(binary, args, { ...options, signal }),
          { signal: parentSignal, timeoutMs: Math.max(1_000, timeoutMs) },
        );
        return { ok: true, verified: true };
      } catch {
        return { ok: false, verified: false };
      }
    },
    async model(selection, _capability, authentication, parentSignal) {
      const baseUrl = selection.baseUrl ?? "https://api.openai.com/v1";
      try {
        const response = await fetchOnce(
          new URL("models", `${baseUrl.replace(/\/?$/, "/")}`),
          {
            method: "GET",
            ...(authentication?.bearerToken
              ? { headers: { Authorization: `Bearer ${authentication.bearerToken}` } }
              : {}),
          },
          parentSignal,
        );
        if (!response.ok) return { ok: false, verified: false };
        const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
        const exists = body.data?.some((item) => item.id === selection.model) === true;
        return { ok: exists, verified: false };
      } catch {
        return { ok: false, verified: false };
      }
    },
    async api(request, parentSignal) {
      try {
        const response = await fetchOnce(
          request.url,
          { method: request.method, headers: request.headers },
          parentSignal,
        );
        if (!response.ok) return { ok: false, verified: false };
        if (request.service === "baidu") {
          const body = (await response.json()) as { error_code?: unknown; error?: unknown };
          const businessOk = body.error_code === undefined && body.error === undefined;
          return { ok: businessOk, verified: businessOk };
        }
        return { ok: true, verified: true };
      } catch {
        return { ok: false, verified: false };
      }
    },
    async feishuAppBot(appId, appSecret, parentSignal) {
      try {
        const tokenResponse = await fetchOnce(
          "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
          {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
          },
          parentSignal,
        );
        if (!tokenResponse.ok) return { ok: false, verified: false };
        const tokenBody = (await tokenResponse.json()) as { code?: unknown; tenant_access_token?: unknown };
        if (tokenBody.code !== 0 || typeof tokenBody.tenant_access_token !== "string" || !tokenBody.tenant_access_token) {
          return { ok: false, verified: false };
        }
        const botResponse = await fetchOnce(
          "https://open.feishu.cn/open-apis/bot/v3/info/",
          {
            method: "GET",
            headers: { Authorization: `Bearer ${tokenBody.tenant_access_token}` },
          },
          parentSignal,
        );
        if (!botResponse.ok) return { ok: false, verified: false };
        const botBody = (await botResponse.json()) as {
          code?: unknown;
          bot?: { app_name?: unknown; open_id?: unknown };
        };
        const validBot = botBody.code === 0
          && botBody.bot !== null
          && typeof botBody.bot === "object"
          && ((typeof botBody.bot.app_name === "string" && botBody.bot.app_name.length > 0)
            || (typeof botBody.bot.open_id === "string" && botBody.bot.open_id.length > 0));
        return { ok: validBot, verified: validBot };
      } catch {
        return { ok: false, verified: false };
      }
    },
    async vault(vaultPath, healthFolder) {
      const healthPath = path.join(vaultPath, healthFolder);
      let canaryPath: string | undefined;
      let createdFolder = false;
      let operationOk = false;
      let cleanupOk = true;
      try {
        const vaultReal = await fs.realpath(vaultPath);
        try {
          const stat = await fs.lstat(healthPath);
          if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, verified: false };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await fs.mkdir(healthPath);
          createdFolder = true;
        }
        const healthReal = await fs.realpath(healthPath);
        if (!isInside(healthReal, vaultReal)) return { ok: false, verified: false };
        canaryPath = path.join(healthReal, `canary-${process.pid}-${randomUUID()}`);
        await fs.writeFile(canaryPath, "health", { flag: "wx" });
        operationOk = true;
      } catch {
        operationOk = false;
      } finally {
        if (canaryPath) {
          try {
            await fs.unlink(canaryPath);
          } catch {
            cleanupOk = false;
          }
        }
        if (createdFolder) {
          try {
            await fs.rmdir(healthPath);
          } catch {
            cleanupOk = false;
          }
        }
      }
      return { ok: operationOk && cleanupOk, verified: operationOk && cleanupOk };
    },
  };
}

const REMEDIATION = {
  openai: "https://platform.openai.com/docs/overview",
  x: "https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code",
  baidu: "https://developer.baidu.com/",
  feishu: "https://open.feishu.cn/document/home/index",
  binaries: "https://ffmpeg.org/download.html",
  tesseract: "https://tesseract-ocr.github.io/tessdoc/Installation.html",
  obsidian: "https://help.obsidian.md/Files+and+folders/How+Obsidian+stores+data",
} as const;

function normalizeModel(config: DoctorConfig, capability: ModelCapability): ModelSelection {
  const selected = config.models[capability];
  if ("provider" in selected) return selected as ModelSelection;
  return {
    provider: config.ai?.provider ?? "openai",
    ...(config.ai?.baseUrl ? { baseUrl: config.ai.baseUrl } : {}),
    model: selected.model,
  };
}

async function safeEntry(
  capability: string,
  enabled: boolean,
  probe: (signal: AbortSignal) => Promise<DoctorProbeResult>,
  remediationUrl: string | undefined,
  timeoutMs: number,
): Promise<CapabilityEntry> {
  if (!enabled) {
    return { capability, enabled: false, ok: false, verified: false, status: "disabled", message: "disabled", remediationUrl };
  }
  try {
    const result = await withAbortTimeout(probe, { timeoutMs });
    if (!result.ok) {
      return { capability, enabled: true, ok: false, verified: false, status: "failed", message: "unavailable; see remediation guidance", remediationUrl };
    }
    if (!result.verified) {
      return {
        capability,
        enabled: true,
        ok: true,
        verified: false,
        status: "warning",
        message: "endpoint and selected model exist, but modality is not verified",
        remediationUrl,
      };
    }
    return { capability, enabled: true, ok: true, verified: true, status: "available", message: "available and verified", remediationUrl };
  } catch {
    return { capability, enabled: true, ok: false, verified: false, status: "failed", message: "probe timed out or failed; see remediation guidance", remediationUrl };
  }
}

function fixedEntry(
  capability: string,
  status: "available" | "disabled",
  message: string,
): CapabilityEntry {
  const available = status === "available";
  return {
    capability,
    enabled: available,
    ok: available,
    verified: available,
    status,
    message,
  };
}

async function optionalBinaryEntry(
  capability: string,
  enabled: boolean,
  probe: (signal: AbortSignal) => Promise<DoctorProbeResult>,
  timeoutMs: number,
): Promise<CapabilityEntry> {
  if (!enabled) return fixedEntry(capability, "disabled", "disabled");
  try {
    const result = await withAbortTimeout(probe, { timeoutMs });
    if (result.ok) {
      return {
        capability,
        enabled: true,
        ok: true,
        verified: result.verified === true,
        status: result.verified === true ? "available" : "warning",
        message: result.verified === true ? "available and verified" : "available but not fully verified",
        remediationUrl: REMEDIATION.tesseract,
      };
    }
  } catch {
    // Optional OCR degrades safely below.
  }
  return {
    capability,
    enabled: true,
    ok: false,
    verified: false,
    status: "warning",
    message: "optional image OCR is unavailable; text documents remain enabled",
    remediationUrl: REMEDIATION.tesseract,
  };
}

function apiRequest(service: "x" | "baidu", secrets: DoctorConfig["secrets"]): ApiProbeRequest {
  if (service === "x") {
    return {
      service,
      url: "https://api.x.com/2/users/me",
      method: "GET",
      headers: secrets?.xUserAccessToken ? { Authorization: `Bearer ${secrets.xUserAccessToken}` } : undefined,
    };
  }
  return {
    service,
    url: (() => {
      const url = new URL("https://openapi.baidu.com/rest/2.0/passport/users/getInfo");
      if (secrets?.baiduAccessToken) url.searchParams.set("access_token", secrets.baiduAccessToken);
      return url.toString();
    })(),
    method: "GET",
  };
}

export async function runDoctor(
  config: DoctorConfig,
  probes: DoctorProbes,
  options: { timeoutMs?: number } = {},
): Promise<CapabilityReport> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const entries: Array<Promise<CapabilityEntry>> = [];
  const processing = config.processing ?? {
    documents: { provider: "builtin" as const, complexLayoutFallback: "disabled" as const, imageOcr: "optional" as const },
    transcription: { wordTimestamps: "optional" as const, diarization: "disabled" as const },
  };
  const visualRetrieval = processing.visualRetrieval ?? {
    autoEnabled: true,
    maxEntries: 200,
    maxResults: 12,
    intentTerms: [],
  };
  entries.push(Promise.resolve(fixedEntry("processing:documents:builtin", "available", "built-in bounded document parsing is available")));
  entries.push(Promise.resolve(fixedEntry("processing:complex-layout-fallback", "disabled", "disabled by security policy")));
  entries.push(Promise.resolve(fixedEntry(
    "processing:word-timestamps",
    processing.transcription.wordTimestamps === "optional" ? "available" : "disabled",
    processing.transcription.wordTimestamps === "optional" ? "optional provider-native word timestamps with safe fallback" : "disabled",
  )));
  entries.push(Promise.resolve(fixedEntry("processing:diarization", "disabled", "disabled by security policy")));
  entries.push(Promise.resolve(fixedEntry(
    "processing:visual-retrieval",
    "available",
    `bounded in-memory visual retrieval is available (max ${visualRetrieval.maxEntries} scenes, ${visualRetrieval.maxResults} results; auto ${visualRetrieval.autoEnabled ? "enabled" : "disabled"})`,
  )));
  entries.push(optionalBinaryEntry(
    "processing:image-ocr",
    processing.documents.imageOcr === "optional",
    (signal) => probes.binary("tesseract", ["--version"], { shell: false }, signal),
    Math.max(1_000, timeoutMs),
  ));
  for (const capability of ["transcription", "vision", "summary"] as const) {
    const selection = normalizeModel(config, capability);
    const capabilityKey = config.secrets?.[`${capability}ApiKey`] ?? config.secrets?.aiApiKey;
    entries.push(safeEntry(`model:${capability}`, Boolean(capabilityKey), (signal) => probes.model(selection, capability, { bearerToken: capabilityKey }, signal), REMEDIATION.openai, timeoutMs));
  }
  for (const binary of ["ffmpeg", "ffprobe", "yt-dlp"] as const) {
    const mediaEnabled = true;
    const enabled = ((binary === "ffmpeg" || binary === "ffprobe") && mediaEnabled) || (binary === "yt-dlp" && config.connectors?.bilibili?.enabled === true);
    const versionArgs = binary === "ffmpeg" || binary === "ffprobe" ? ["-version"] : ["--version"];
    entries.push(safeEntry(`binary:${binary}`, enabled, (signal) => probes.binary(binary, versionArgs, { shell: false }, signal), REMEDIATION.binaries, Math.max(1_000, timeoutMs)));
  }
  for (const service of ["baidu", "x"] as const) {
    const enabled = config.connectors?.[service]?.enabled === true;
    entries.push(safeEntry(`api:${service}`, enabled, (signal) => probes.api(apiRequest(service, config.secrets), signal), REMEDIATION[service], timeoutMs));
  }
  const feishu = config.connectors?.feishu;
  const feishuEnabled = feishu?.enabled === true;
  entries.push(safeEntry(
    "api:feishu",
    feishuEnabled,
    (signal) => probes.feishuAppBot(String(feishu?.appId ?? ""), config.secrets?.feishuAppSecret ?? "", signal),
    REMEDIATION.feishu,
    timeoutMs,
  ));
  const vaultPath = typeof config.connectors?.obsidian?.vaultPath === "string" ? config.connectors.obsidian.vaultPath : config.obsidian?.vaultPath;
  const vaultEnabled = config.connectors?.obsidian?.enabled ?? Boolean(vaultPath);
  entries.push(safeEntry("vault:obsidian", vaultEnabled && Boolean(vaultPath), () => probes.vault(vaultPath!, ".mscs-health"), REMEDIATION.obsidian, timeoutMs));
  return Promise.all(entries);
}

export function formatDoctorReport(report: CapabilityReport): string {
  return report.map((entry) => `${entry.status.toUpperCase()} ${entry.capability}: ${entry.message}`).join("\n");
}

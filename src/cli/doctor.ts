import { execFile as nodeExecFile } from "node:child_process";
import { mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import type { ModelCapability, ModelSelection, ProbeResult } from "./setup.js";

const execFile = promisify(nodeExecFile);

export interface CapabilityEntry {
  capability: string;
  enabled: boolean;
  ok: boolean;
  message: string;
  remediationUrl?: string;
}

export type CapabilityReport = CapabilityEntry[];

type ConnectorName = "baidu" | "x" | "bilibili" | "obsidian" | "feishu";

export interface DoctorConfig {
  models: Record<ModelCapability, ModelSelection | { model: string }>;
  connectors?: Partial<Record<ConnectorName, { enabled: boolean; [key: string]: unknown }>>;
  obsidian?: { vaultPath: string };
  ai?: { provider?: "openai" | "openai-compatible"; baseUrl?: string };
  readonly secrets?: Readonly<Record<string, string | undefined>>;
}

export interface ApiProbeRequest {
  service: Exclude<ConnectorName, "obsidian" | "bilibili">;
  url: string;
  method: "GET";
  headers?: Readonly<Record<string, string>>;
}

export interface DoctorProbes {
  binary(binary: string, args: readonly string[], options: { shell: false }): Promise<ProbeResult>;
  model(
    selection: ModelSelection,
    capability: ModelCapability,
    authentication?: { bearerToken?: string },
  ): Promise<ProbeResult>;
  api(request: ApiProbeRequest): Promise<ProbeResult>;
  vault(vaultPath: string, healthFolder: ".mscs-health"): Promise<ProbeResult>;
}

interface SystemProbeDependencies {
  execFile?: (
    file: string,
    args: readonly string[],
    options: { shell: false },
  ) => Promise<{ stdout?: string }>;
  fetch?: typeof globalThis.fetch;
}

export function createSystemDoctorProbes(dependencies: SystemProbeDependencies = {}): DoctorProbes {
  const runExec = dependencies.execFile ?? (execFile as SystemProbeDependencies["execFile"]);
  const runFetch = dependencies.fetch ?? globalThis.fetch;
  return {
    async binary(binary, args, options) {
      try {
        await runExec!(binary, args, options);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    async model(selection, _capability, authentication) {
      const baseUrl = selection.baseUrl ?? "https://api.openai.com/v1";
      try {
        const response = await runFetch(new URL("models", `${baseUrl.replace(/\/?$/, "/")}`), {
          method: "GET",
          ...(authentication?.bearerToken
            ? { headers: { Authorization: `Bearer ${authentication.bearerToken}` } }
            : {}),
        });
        return { ok: response.ok };
      } catch {
        return { ok: false };
      }
    },
    async api(request) {
      try {
        const response = await runFetch(request.url, {
          method: request.method,
          headers: request.headers,
          redirect: "error",
        });
        return { ok: response.ok };
      } catch {
        return { ok: false };
      }
    },
    async vault(vaultPath, healthFolder) {
      const healthPath = path.join(vaultPath, healthFolder);
      const canaryPath = path.join(healthPath, `canary-${process.pid}-${randomUUID()}`);
      let createdFolder = false;
      let createdCanary = false;
      try {
        try {
          await mkdir(healthPath);
          createdFolder = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        await writeFile(canaryPath, "health", { flag: "wx" });
        createdCanary = true;
        return { ok: true };
      } catch {
        return { ok: false };
      } finally {
        if (createdCanary) await unlink(canaryPath).catch(() => undefined);
        if (createdFolder) await rmdir(healthPath).catch(() => undefined);
      }
    },
  };
}

const REMEDIATION = {
  openai: "https://platform.openai.com/docs/overview",
  x: "https://developer.x.com/en/docs/x-api",
  baidu: "https://developer.baidu.com/",
  feishu: "https://open.feishu.cn/document/home/index",
  binaries: "https://ffmpeg.org/download.html",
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
  probe: () => Promise<ProbeResult>,
  remediationUrl?: string,
): Promise<CapabilityEntry> {
  if (!enabled) return { capability, enabled: false, ok: false, message: "disabled", remediationUrl };
  try {
    const result = await probe();
    return {
      capability,
      enabled: true,
      ok: result.ok,
      message: result.ok ? "available" : "unavailable; see remediation guidance",
      remediationUrl,
    };
  } catch {
    return {
      capability,
      enabled: true,
      ok: false,
      message: "probe failed; see remediation guidance",
      remediationUrl,
    };
  }
}

function apiRequest(service: "x" | "baidu" | "feishu", secrets: DoctorConfig["secrets"]): ApiProbeRequest {
  if (service === "x") {
    return {
      service,
      url: "https://api.x.com/2/users/me",
      method: "GET",
      headers: secrets?.xBearerToken ? { Authorization: `Bearer ${secrets.xBearerToken}` } : undefined,
    };
  }
  if (service === "baidu") {
    return {
      service,
      url: "https://openapi.baidu.com/rest/2.0/passport/users/getInfo",
      method: "GET",
      headers: secrets?.baiduAccessToken ? { Authorization: `Bearer ${secrets.baiduAccessToken}` } : undefined,
    };
  }
  return {
    service,
    url: "https://open.feishu.cn/open-apis/bot/v3/info/",
    method: "GET",
    headers: secrets?.feishuTenantAccessToken
      ? { Authorization: `Bearer ${secrets.feishuTenantAccessToken}` }
      : undefined,
  };
}

export async function runDoctor(config: DoctorConfig, probes: DoctorProbes): Promise<CapabilityReport> {
  const entries: Array<Promise<CapabilityEntry>> = [];
  for (const capability of ["transcription", "vision", "summary"] as const) {
    const selection = normalizeModel(config, capability);
    entries.push(
      safeEntry(
        `model:${capability}`,
        true,
        () => probes.model(selection, capability, { bearerToken: config.secrets?.aiApiKey }),
        REMEDIATION.openai,
      ),
    );
  }
  for (const binary of ["ffmpeg", "ffprobe", "yt-dlp", "tesseract"] as const) {
    entries.push(
      safeEntry(
        `binary:${binary}`,
        true,
        () => probes.binary(binary, ["--version"], { shell: false }),
        REMEDIATION.binaries,
      ),
    );
  }

  for (const service of ["baidu", "x", "feishu"] as const) {
    const enabled = config.connectors?.[service]?.enabled === true;
    entries.push(
      safeEntry(
        `api:${service}`,
        enabled,
        () => probes.api(apiRequest(service, config.secrets)),
        REMEDIATION[service],
      ),
    );
  }
  const vaultPath =
    typeof config.connectors?.obsidian?.vaultPath === "string"
      ? config.connectors.obsidian.vaultPath
      : config.obsidian?.vaultPath;
  const vaultEnabled = config.connectors?.obsidian?.enabled ?? Boolean(vaultPath);
  entries.push(
    safeEntry(
      "vault:obsidian",
      vaultEnabled && Boolean(vaultPath),
      () => probes.vault(vaultPath!, ".mscs-health"),
      REMEDIATION.obsidian,
    ),
  );
  return Promise.all(entries);
}

export function formatDoctorReport(report: CapabilityReport): string {
  return report
    .map((entry) => `${entry.ok ? "OK" : entry.enabled ? "FAIL" : "SKIP"} ${entry.capability}: ${entry.message}`)
    .join("\n");
}

import { chmod, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { parse as parseEnv } from "dotenv";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { buildInfo } from "./index.js";
import { createSystemDoctorProbes, formatDoctorReport, runDoctor, type DoctorConfig, type DoctorProbes } from "./cli/doctor.js";
import { ReadlinePromptIo, withAbortTimeout, type PromptIo } from "./cli/prompts.js";
import { runSetup, type ModelCapability, type ModelSelection, type SetupProbes, type SetupResult } from "./cli/setup.js";

export interface CliIo {
  writeOutput(message: string): void;
  writeError(message: string): void;
}

export interface CliDependencies {
  cwd?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  promptIo?: PromptIo;
  setupProbes?: SetupProbes;
  doctorProbes?: DoctorProbes;
  timeoutMs?: number;
}

const defaultIo: CliIo = {
  writeOutput: (message) => console.log(message),
  writeError: (message) => console.error(message),
};

const commands = new Set(["setup", "doctor", "mcp", "worker", "digest"]);
const usage = "Usage: mscs <command>\nCommands: setup, doctor [--json], mcp, worker, digest";

function secretEnvironmentName(key: string): string {
  const names: Record<string, string> = {
    baiduAccessToken: "BAIDU_ACCESS_TOKEN",
    xUserAccessToken: "X_USER_ACCESS_TOKEN",
    feishuAppSecret: "FEISHU_APP_SECRET",
  };
  return names[key] ?? key.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function atomicWriteWithBackup(filePath: string, content: string, mode?: number): Promise<void> {
  const nonce = `${Date.now().toString().padStart(13, "0")}-${process.hrtime.bigint().toString().padStart(20, "0")}-${randomUUID()}`;
  const temporaryPath = `${filePath}.tmp-${nonce}`;
  const backupPath = `${filePath}.bak-${nonce}`;
  let backedUp = false;
  let installed = false;
  await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx", ...(mode ? { mode } : {}) });
  const tightenPermissions = async (target: string) => {
    if (!mode) return;
    try {
      await chmod(target, mode);
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
  };
  await tightenPermissions(temporaryPath);
  try {
    try {
      await tightenPermissions(filePath);
      await rename(filePath, backupPath);
      backedUp = true;
      await tightenPermissions(backupPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(temporaryPath, filePath);
    installed = true;
    await tightenPermissions(filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    if (installed) await unlink(filePath).catch(() => undefined);
    if (backedUp) await rename(backupPath, filePath).catch(() => undefined);
    throw error;
  }
}

async function pruneBackups(filePath: string, maximum: number, mode?: number): Promise<void> {
  const directory = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.bak-`;
  const backups = (await readdir(directory)).filter((name) => name.startsWith(prefix)).sort().reverse();
  for (const name of backups.slice(0, maximum)) {
    if (mode) {
      try {
        await chmod(path.join(directory, name), mode);
      } catch (error) {
        if (process.platform !== "win32") throw error;
      }
    }
  }
  for (const name of backups.slice(maximum)) await unlink(path.join(directory, name));
}

function mergeEnvironment(existing: string | undefined, secrets: Readonly<Record<string, string>>): string {
  const managedNames = new Set(["AI_API_KEY", "TRANSCRIPTION_API_KEY", "VISION_API_KEY", "SUMMARY_API_KEY", "BAIDU_ACCESS_TOKEN", "X_USER_ACCESS_TOKEN", "FEISHU_APP_SECRET"]);
  const replacements = new Map(Object.entries(secrets).map(([key, value]) => [secretEnvironmentName(key), value]));
  if ((existing === undefined || existing.length === 0) && replacements.size === 0) return "";
  const emitted = new Set<string>();
  const lines = (existing ?? "").split(/\r?\n/).flatMap((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match || !managedNames.has(match[1]!)) return [line];
    const name = match[1]!;
    const replacement = replacements.get(name);
    if (replacement === undefined) return [line];
    if (emitted.has(name)) return [];
    emitted.add(name);
    return [`${name}=${JSON.stringify(replacement)}`];
  });
  for (const [name, value] of replacements) {
    if (!emitted.has(name)) lines.push(`${name}=${JSON.stringify(value)}`);
  }
  return `${lines.filter((line, index, all) => line !== "" || index < all.length - 1).join("\n").replace(/\n*$/, "")}\n`;
}

export async function writeSetupFiles(result: SetupResult, cwd: string): Promise<void> {
  const configPath = path.join(cwd, "mscs.config.yaml");
  const envPath = path.join(cwd, ".env");
  const existingConfig = await readOptional(configPath);
  const parsedExisting = existingConfig ? parseYaml(existingConfig) : undefined;
  const preserved = parsedExisting !== null && typeof parsedExisting === "object" && !Array.isArray(parsedExisting)
    ? parsedExisting as Record<string, unknown>
    : {};
  const configuredVault = result.connectors.obsidian.vaultPath ?? path.join(cwd, ".mscs-disabled-vault");
  const configText = stringifyYaml({
    ...preserved,
    cacheRoot: preserved.cacheRoot ?? path.join(cwd, ".mscs-cache"),
    obsidian: preserved.obsidian ?? { vaultPath: configuredVault },
    models: result.models,
    processing: result.processing,
    connectors: result.connectors,
  });
  const envText = mergeEnvironment(await readOptional(envPath), result.secrets);
  await atomicWriteWithBackup(configPath, configText);
  await atomicWriteWithBackup(envPath, envText, 0o600);
  await pruneBackups(configPath, 3);
  await pruneBackups(envPath, 3, 0o600);
}

function modelBaseUrl(selection: ModelSelection): string {
  return selection.baseUrl ?? "https://api.openai.com/v1";
}

function createDefaultSetupProbes(
  environment: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): SetupProbes {
  const credential = (capability: ModelCapability) =>
    environment[`${capability.toUpperCase()}_API_KEY`] ?? environment.AI_API_KEY ?? environment.OPENAI_API_KEY;
  const request = async (url: URL, init: RequestInit, signal?: AbortSignal) => {
    const response = await withAbortTimeout(
      (operationSignal) => fetch(url, { ...init, signal: operationSignal, redirect: "error" }),
      { signal, timeoutMs },
    );
    return response;
  };
  return {
    async discoverModels(_provider, baseUrl, capability, signal) {
      const key = credential(capability);
      if (!key) return [];
      const response = await request(
        new URL("models", `${(baseUrl ?? "https://api.openai.com/v1").replace(/\/?$/, "/")}`),
        { method: "GET", headers: { Authorization: `Bearer ${key}` } },
        signal,
      );
      if (!response.ok) return [];
      const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
      return body.data?.flatMap((item) => typeof item.id === "string" ? [item.id] : []) ?? [];
    },
    async probeModel(selection, capability, signal) {
      const key = credential(capability);
      if (!key) return { ok: true, message: "deferred until doctor" };
      const base = `${modelBaseUrl(selection).replace(/\/?$/, "/")}`;
      let url: URL;
      let body: BodyInit;
      let headers: Record<string, string> = { Authorization: `Bearer ${key}` };
      if (capability === "transcription") {
        url = new URL("audio/transcriptions", base);
        const form = new FormData();
        form.append("model", selection.model);
        form.append("file", new Blob([new Uint8Array([0])], { type: "audio/wav" }), "probe.wav");
        body = form;
      } else {
        url = new URL("responses", base);
        headers = { ...headers, "Content-Type": "application/json" };
        body = JSON.stringify({
          model: selection.model,
          max_output_tokens: 1,
          input: capability === "vision"
            ? [{ role: "user", content: [{ type: "input_text", text: "probe" }, { type: "input_image", image_url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" }] }]
            : "probe",
        });
      }
      try {
        const response = await request(url, { method: "POST", headers, body }, signal);
        return { ok: response.ok };
      } catch {
        return { ok: false };
      }
    },
  };
}

async function loadDoctorConfig(cwd: string, environment: Readonly<Record<string, string | undefined>>): Promise<DoctorConfig> {
  let parsed: DoctorConfig;
  try {
    const yaml = await readFile(path.join(cwd, "mscs.config.yaml"), "utf8"); parsed = parseYaml(yaml) as DoctorConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    parsed = { models: { transcription: { model: "unconfigured" }, vision: { model: "unconfigured" }, summary: { model: "unconfigured" } }, connectors: { baidu: { enabled: false }, x: { enabled: false }, bilibili: { enabled: false }, obsidian: { enabled: false }, feishu: { enabled: false } } };
  }
  let fileEnvironment: Record<string, string> = {};
  try {
    fileEnvironment = parseEnv(await readFile(path.join(cwd, ".env"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const env = { ...fileEnvironment, ...environment };
  Object.defineProperty(parsed, "secrets", {
    enumerable: false,
    value: Object.freeze({
      aiApiKey: env.AI_API_KEY ?? env.OPENAI_API_KEY,
      transcriptionApiKey: env.TRANSCRIPTION_API_KEY,
      visionApiKey: env.VISION_API_KEY,
      summaryApiKey: env.SUMMARY_API_KEY,
      baiduAccessToken: env.BAIDU_ACCESS_TOKEN,
      xUserAccessToken: env.X_USER_ACCESS_TOKEN,
      feishuAppSecret: env.FEISHU_APP_SECRET,
    }),
  });
  return parsed;
}

export async function runCli(
  args: readonly string[],
  io: CliIo = defaultIo,
  dependencies: CliDependencies = {},
): Promise<number> {
  const [command, ...extraArgs] = args;
  const cwd = dependencies.cwd ?? process.cwd();
  const environment = dependencies.environment ?? process.env;
  const timeoutMs = dependencies.timeoutMs
    ?? (environment.MSCS_TIMEOUT_MS === undefined ? 10_000 : Number(environment.MSCS_TIMEOUT_MS));

  if (command === "--version" || command === "-v") {
    io.writeOutput(buildInfo().version);
    return 0;
  }
  if (command === "--help" || command === "-h") {
    io.writeOutput(usage);
    return 0;
  }
  if (!command) {
    io.writeError(`Missing command.\n${usage}`);
    return 1;
  }
  if (!commands.has(command)) {
    io.writeError(`Unknown command "${command}".\n${usage}`);
    return 1;
  }
  if ((command === "setup" || command === "doctor") && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    io.writeError("MSCS_TIMEOUT_MS must be a finite positive number.");
    return 1;
  }
  if (command === "setup") {
    if (extraArgs.length > 0) {
      io.writeError("Usage: mscs setup");
      return 1;
    }
    const prompt = dependencies.promptIo ?? new ReadlinePromptIo();
    try {
      const result = await runSetup(
        prompt,
        dependencies.setupProbes ?? createDefaultSetupProbes(environment, timeoutMs),
        { timeoutMs },
      );
      await writeSetupFiles(result, cwd);
      io.writeOutput("Wrote mscs.config.yaml and .env. Secrets were not displayed. Setup remains unverified: run `mscs doctor` successfully before processing sources.");
      return 0;
    } catch {
      io.writeError("Setup failed. No secret value was displayed.");
      return 1;
    } finally {
      if (prompt instanceof ReadlinePromptIo) prompt.close();
    }
  }
  if (command === "doctor") {
    if (extraArgs.some((arg) => arg !== "--json") || extraArgs.length > 1) {
      io.writeError("Usage: mscs doctor [--json]");
      return 1;
    }
    try {
      const config = await loadDoctorConfig(cwd, environment);
      const report = await runDoctor(
        config,
        dependencies.doctorProbes ?? createSystemDoctorProbes({ timeoutMs }),
        { timeoutMs },
      );
      io.writeOutput(extraArgs[0] === "--json" ? JSON.stringify(report) : formatDoctorReport(report));
      return report.some((entry) => entry.status === "failed") ? 1 : 0;
    } catch {
      io.writeError("Doctor could not load configuration or complete diagnostics.");
      return 1;
    }
  }
  if (extraArgs.length > 0) {
    io.writeError(`Command "${command}" does not accept arguments.`);
    return 1;
  }
  io.writeError(`${command} is not implemented or configured.`);
  return 1;
}

export function runMcpCli(args: readonly string[], io: CliIo = defaultIo): number {
  if (args.length > 0) {
    io.writeError("Usage: mscs-mcp");
    return 1;
  }
  io.writeError("MCP transport is not implemented or configured.");
  return 1;
}

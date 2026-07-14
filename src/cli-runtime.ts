import { readFile, writeFile } from "node:fs/promises";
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
    baiduClientSecret: "BAIDU_CLIENT_SECRET",
    xUserAccessToken: "X_USER_ACCESS_TOKEN",
    bilibiliCookie: "BILIBILI_COOKIE",
    feishuAppSecret: "FEISHU_APP_SECRET",
  };
  return names[key] ?? key.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

export async function writeSetupFiles(result: SetupResult, cwd: string): Promise<void> {
  const configPath = path.join(cwd, "mscs.config.yaml");
  const envPath = path.join(cwd, ".env");
  await writeFile(configPath, stringifyYaml({ models: result.models, connectors: result.connectors }), "utf8");
  const envText = Object.entries(result.secrets)
    .map(([key, value]) => `${secretEnvironmentName(key)}=${JSON.stringify(value)}`)
    .join("\n");
  await writeFile(envPath, envText ? `${envText}\n` : "", { encoding: "utf8", mode: 0o600 });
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
  const yaml = await readFile(path.join(cwd, "mscs.config.yaml"), "utf8");
  const parsed = parseYaml(yaml) as DoctorConfig;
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
      baiduAccessToken: env.BAIDU_ACCESS_TOKEN,
      xUserAccessToken: env.X_USER_ACCESS_TOKEN,
      bilibiliCookie: env.BILIBILI_COOKIE,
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
  const timeoutMs = dependencies.timeoutMs ?? Number(environment.MSCS_TIMEOUT_MS ?? 10_000);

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
      io.writeOutput("Wrote mscs.config.yaml and .env. Secrets were not displayed.");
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

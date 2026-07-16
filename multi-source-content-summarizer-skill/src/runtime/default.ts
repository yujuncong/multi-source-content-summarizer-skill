import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { parse as parseEnv } from "dotenv";

import { createConfiguredOpenAIClient } from "../ai/openai-client.js";
import { createSummaryProvider } from "../ai/summary.js";
import { createTranscriptionProvider } from "../ai/transcription.js";
import { createVisionProvider } from "../ai/vision.js";
import { CacheManager } from "../cache/manager.js";
import { loadConfig } from "../config/load.js";
import type { AppConfig } from "../config/schema.js";
import { openDatabase } from "../db/database.js";
import type { FrameEvidence, SourceConnector, SourceKind, TranscriptSegment, VisionProvider } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { JobRepository } from "../jobs/repository.js";
import { JobService, type DigestService } from "../jobs/service.js";
import { JobWorker, type WorkerPipeline } from "../jobs/worker.js";
import { MediaProcessor } from "../media/process.js";
import { DailyDigestService } from "../notifications/digest.js";
import { FeishuBotDelivery, LarkCliDelivery, RepositoryDigestStepStore } from "../notifications/feishu.js";
import { createObsidianOutputAdapter } from "../outputs/obsidian.js";
import { BaiduClient } from "../sources/baidu/client.js";
import { BaiduConnector } from "../sources/baidu/connector.js";
import { BilibiliConnector } from "../sources/bilibili/connector.js";
import { SafeProcessRunner } from "../sources/process-runner.js";
import { WebConnector } from "../sources/web/connector.js";
import { XConnector } from "../sources/x/connector.js";
import { LocalFileConnector } from "../sources/local/connector.js";

type Environment = Readonly<Record<string, string | undefined>>;
export interface DefaultRuntimeOptions { cwd?: string; environment?: Environment }
export interface MscsRuntime { service: JobService; worker: JobWorker; digest?: DigestService; close(): void }

async function fileEnvironment(cwd: string): Promise<Record<string, string>> {
  try { return parseEnv(await readFile(path.join(cwd, ".env"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
}

function lazyClient(config: AppConfig, capability: "transcription" | "vision" | "summary") {
  return () => {
    const selection = config.models[capability]; const apiKey = config.secrets.aiApiKeys[capability];
    if (!apiKey) throw new AppError({ code: "AI_CONFIG_INVALID", retryable: false, publicMessage: `AI API key is required for ${capability}` });
    return { client: createConfiguredOpenAIClient({ apiKey, ...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}) }), model: selection.model };
  };
}

async function frameFiles(root: string): Promise<string[]> {
  const output: string[] = [];
  for (const name of await readdir(root, { withFileTypes: true })) {
    const target = path.join(root, name.name);
    if (name.isDirectory() && !name.isSymbolicLink()) output.push(...await frameFiles(target));
    else if (name.isFile() && /\.(?:jpe?g|png|webp)$/i.test(name.name)) output.push(target);
  }
  return output.sort();
}

export async function analyzeFramesWithProvider(files: readonly string[], jobDir: string, provider: VisionProvider, signal: AbortSignal): Promise<{ frames: FrameEvidence[]; files: string[] }> {
  const targetDir = path.join(jobDir, `.vision-input-${randomUUID()}`); await mkdir(targetDir, { mode: 0o700 }); const copies: string[] = [];
  for (let index = 0; index < files.length; index += 1) { signal.throwIfAborted(); const target = path.join(targetDir, `${index * 5_000}.jpg`); await copyFile(files[index]!, target); copies.push(target); }
  const frames = await provider.analyze({ mediaPath: copies[0] ?? "", targetDir, signal }); return { frames, files: copies };
}

function connectors(config: AppConfig, environment: Environment, runner: SafeProcessRunner): Partial<Record<SourceKind, SourceConnector>> {
  const result: Partial<Record<SourceKind, SourceConnector>> = { web: new WebConnector(), local: new LocalFileConnector() };
  if (config.connectors?.baidu?.enabled && environment.BAIDU_ACCESS_TOKEN) result.baidu = new BaiduConnector({ client: new BaiduClient({ accessToken: environment.BAIDU_ACCESS_TOKEN }) });
  if (config.connectors?.x?.enabled && environment.X_USER_ACCESS_TOKEN) result.x = new XConnector({ bearerToken: environment.X_USER_ACCESS_TOKEN });
  if (config.connectors?.bilibili?.enabled) result.bilibili = new BilibiliConnector({ runner });
  return result;
}

function pipeline(config: AppConfig, repository: JobRepository, sourceConnectors: Partial<Record<SourceKind, SourceConnector>>): WorkerPipeline {
  const cache = new CacheManager({ cacheRoot: config.cacheRoot, repository });
  const output = config.connectors?.obsidian?.enabled === false ? undefined : createObsidianOutputAdapter({ vaultPath: config.obsidian.vaultPath, staging: true });
  const transcription = lazyClient(config, "transcription"); const vision = lazyClient(config, "vision"); const summary = lazyClient(config, "summary");
  return {
    async acquire({ source, sourceLocator, targetDir, signal }) {
      const connector = sourceConnectors[source.kind]; if (!connector) throw new AppError({ code: "SOURCE_UNAVAILABLE", retryable: false, publicMessage: `Source connector is unavailable: ${source.kind}` });
      return connector.acquire({ source: sourceLocator, signal }, targetDir);
    },
    async transcribe({ acquired, targetDir, signal }) {
      if (!acquired.files.length) return { transcript: [] as TranscriptSegment[], files: [] };
      const prepared = await new MediaProcessor({ signal }).prepare(acquired.files[0]!, targetDir);
      const selected = transcription(); const transcript = await createTranscriptionProvider(selected as unknown as Parameters<typeof createTranscriptionProvider>[0]).transcribe({ mediaPath: prepared.audioPath, signal });
      return { transcript, files: [prepared.audioPath, ...prepared.candidates.map((candidate) => candidate.path)] };
    },
    async analyze({ targetDir, signal, acquired }) {
      if (!acquired.files.length) return { frames: [] as FrameEvidence[], files: [] };
      const files = await frameFiles(targetDir); const selected = vision(); const provider = createVisionProvider(selected as unknown as Parameters<typeof createVisionProvider>[0]); return analyzeFramesWithProvider(files, targetDir, provider, signal);
    },
    async summarize({ source, acquired, transcript, frames, signal }) { const selected = summary(); return createSummaryProvider(selected).summarize({ source, transcript, frames, ...(acquired.text ? { sourceText: acquired.text } : {}), signal }); },
    async publish({ source, summary: result, transcript, versionHash, signal }) { if (!output) throw new AppError({ code: "OBSIDIAN_DISABLED", retryable: false, publicMessage: "Obsidian publishing is disabled" }); return output.publish({ source, summary: result, signal }, { versionHash, transcriptReference: `${transcript.length} timestamped segments` }); },
    async cleanup({ jobId, retainedPaths }) { await cache.cleanupJob(jobId, retainedPaths); },
  };
}

function digest(config: AppConfig, repository: JobRepository, runner: SafeProcessRunner): DigestService | undefined {
  const feishu = config.connectors?.feishu; if (!feishu?.enabled || !feishu.targetType || !feishu.targetId || !feishu.authMode) return undefined;
  const target = { type: feishu.targetType, id: feishu.targetId }; const targetKey = `${target.type}:${target.id}`;
  return new DailyDigestService({ repository, target: targetKey, cacheRoot: config.cacheRoot, deliveryFactory: ({ digestKey, claimToken }) => {
    const steps = new RepositoryDigestStepStore(repository, digestKey, claimToken);
    if (feishu.authMode === "lark-cli-user") return new LarkCliDelivery({ target, runner, steps });
    if (!feishu.appId || !config.secrets.feishuAppSecret) throw new AppError({ code: "FEISHU_CONFIG_INVALID", retryable: false, publicMessage: "Feishu app credentials are required" });
    return new FeishuBotDelivery({ appId: feishu.appId, appSecret: config.secrets.feishuAppSecret, target, steps });
  } });
}

export async function createMscsRuntime(options: DefaultRuntimeOptions = {}): Promise<MscsRuntime> {
  const cwd = path.resolve(options.cwd ?? process.cwd()); const environment = { ...await fileEnvironment(cwd), ...(options.environment ?? process.env) };
  const configuredPath = environment.MSCS_CONFIG_PATH; const configPath = configuredPath ? path.resolve(cwd, configuredPath) : path.join(cwd, "mscs.config.yaml");
  const config = loadConfig(configPath, environment); const database = openDatabase(config); const repository = new JobRepository(database); const runner = new SafeProcessRunner();
  const sourceConnectors = connectors(config, environment, runner); const digestService = digest(config, repository, runner);
  const cache = new CacheManager({ cacheRoot: config.cacheRoot, repository });
  const service = new JobService({ repository, connectors: sourceConnectors, cleanup: { async cleanup(jobId) { const result = await cache.cleanupJob(jobId, []); return { deferredUntil: result.deferredUntil }; } }, ...(digestService ? { digest: digestService } : {}) });
  const worker = new JobWorker({ repository, cacheRoot: config.cacheRoot, pipeline: pipeline(config, repository, sourceConnectors), workerId: `worker-${process.pid}` });
  return { service, worker, ...(digestService ? { digest: digestService } : {}), close: () => database.close() };
}

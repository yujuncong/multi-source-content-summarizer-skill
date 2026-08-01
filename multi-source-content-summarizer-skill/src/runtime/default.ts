import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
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
import type { FrameEvidence, OutputAdapter, SourceConnector, SourceKind, SummaryProvider, TranscriptSegment, TranscriptionProvider, VisionProvider } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { buildEvidenceBundle } from "../evidence/normalize.js";
import { CollectionRepository } from "../collections/repository.js";
import { CollectionService } from "../collections/service.js";
import { OpenAiSourceDistiller } from "../collections/distiller.js";
import { OpenAiCollectionSynthesizer } from "../collections/collection-synthesizer.js";
import { CollectionWorker } from "../collections/worker.js";
import { createCollectionOutputAdapter } from "../outputs/collection.js";
import { SkillCandidateWriter } from "../skills/candidate-writer.js";
import { RoundRobinWorker } from "./round-robin-worker.js";
import type { RunOnceWorker } from "../jobs/worker-loop.js";
import { JobRepository } from "../jobs/repository.js";
import { JobService, type DigestService } from "../jobs/service.js";
import { JobWorker, type JobWorkerOptions, type WorkerPipeline } from "../jobs/worker.js";
import { MediaProcessor } from "../media/process.js";
import { createTesseractCliOcrEngine, type OcrEngine } from "../media/ocr.js";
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
import { parseTimedSubtitles } from "../sources/subtitles.js";
import { selectVisualEvidence } from "../visual/retrieval.js";
import { renameDirectoryWithRetry } from "./files.js";

type Environment = Readonly<Record<string, string | undefined>>;
export interface RuntimeDependencies {
  connectors?: Partial<Record<SourceKind, SourceConnector>>;
  transcriptionProvider?: TranscriptionProvider;
  visionProvider?: VisionProvider;
  summaryProvider?: SummaryProvider;
  outputAdapter?: OutputAdapter;
  documentOcrEngine?: OcrEngine;
  mediaProcessorFactory?: (signal: AbortSignal) => Pick<MediaProcessor, "prepare">;
}
export interface DefaultRuntimeOptions { cwd?: string; environment?: Environment; dependencies?: RuntimeDependencies; worker?: Partial<Pick<JobWorkerOptions, "workerId" | "retry" | "crashHook" | "leaseMs">> }
export interface MscsRuntime { service: JobService; worker: RunOnceWorker; collections: CollectionService; digest?: DigestService; close(): void }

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

type ResponsesClient = {
  responses: {
    create(body: Record<string, unknown>, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown>;
  };
};

function lazyResponsesClient(factory: ReturnType<typeof lazyClient>): ResponsesClient {
  return {
    responses: {
      async create(body, options) {
        return factory().client.responses.create(body as never, options as never) as Promise<unknown>;
      },
    },
  };
}

async function removeOwnedDirectory(jobDir: string, target: string): Promise<void> {
  try {
    const root = await realpath(jobDir); const lexical = path.resolve(target); const stats = await lstat(lexical); const resolved = await realpath(lexical); const relative = path.relative(root, resolved);
    if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== lexical || relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new AppError({ code: "RUNTIME_STAGING_UNSAFE", retryable: false, publicMessage: "Runtime staging directory is unsafe" });
    await rm(lexical, { recursive: true, force: false });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function analyzeFramesWithProvider(files: readonly { path: string; timestampMs: number }[], jobDir: string, provider: VisionProvider, signal: AbortSignal): Promise<{ frames: FrameEvidence[]; files: string[] }> {
  const targetDir = path.join(jobDir, `.vision-input-${randomUUID()}`); await mkdir(targetDir, { mode: 0o700 }); const copies: string[] = [];
  try {
    for (const file of files) { signal.throwIfAborted(); const target = path.join(targetDir, `${file.timestampMs}.jpg`); await copyFile(file.path, target); copies.push(target); }
    const frames = await provider.analyze({ mediaPath: copies[0] ?? "", targetDir, signal }); return { frames, files: copies };
  } catch (error) { await removeOwnedDirectory(jobDir, targetDir); throw error; }
}

function connectors(config: AppConfig, environment: Environment, runner: SafeProcessRunner): Partial<Record<SourceKind, SourceConnector>> {
  const result: Partial<Record<SourceKind, SourceConnector>> = { web: new WebConnector(), local: new LocalFileConnector() };
  if (config.connectors?.baidu?.enabled && environment.BAIDU_ACCESS_TOKEN) result.baidu = new BaiduConnector({ client: new BaiduClient({ accessToken: environment.BAIDU_ACCESS_TOKEN }) });
  if (config.connectors?.x?.enabled && environment.X_USER_ACCESS_TOKEN) result.x = new XConnector({ bearerToken: environment.X_USER_ACCESS_TOKEN });
  if (config.connectors?.bilibili?.enabled) result.bilibili = new BilibiliConnector({ runner });
  return result;
}

function pipeline(config: AppConfig, repository: JobRepository, sourceConnectors: Partial<Record<SourceKind, SourceConnector>>, dependencies: RuntimeDependencies = {}): WorkerPipeline {
  const cache = new CacheManager({ cacheRoot: config.cacheRoot, repository });
  const output = config.connectors?.obsidian?.enabled === false ? undefined : dependencies.outputAdapter ?? createObsidianOutputAdapter({ vaultPath: config.obsidian.vaultPath, staging: true });
  const transcription = lazyClient(config, "transcription"); const vision = lazyClient(config, "vision"); const summary = lazyClient(config, "summary");
  return {
    async acquire({ source, sourceLocator, request, targetDir, signal }) {
      const connector = sourceConnectors[source.kind]; if (!connector) throw new AppError({ code: "SOURCE_UNAVAILABLE", retryable: false, publicMessage: `Source connector is unavailable: ${source.kind}` });
      return connector.acquire({ source: sourceLocator, signal, intent: { screenshots: { requested: request.screenshots.policy !== "none" && request.screenshots.maxCount > 0, maxCount: request.screenshots.maxCount } } }, targetDir);
    },
    async transcribe({ acquired, targetDir, signal }) {
      const subtitles = acquired.artifacts?.filter((artifact) => artifact.kind === "timed-subtitles") ?? [];
      const subtitleTranscript = subtitles.length ? (await Promise.all(subtitles.map(async (artifact) => parseTimedSubtitles(await readFile(artifact.path, "utf8"), artifact.format)))).flat().sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs) : undefined;
      const media = acquired.artifacts?.find((artifact) => artifact.kind === "media") ?? (!acquired.artifacts && acquired.files[0] ? { kind: "media" as const, path: acquired.files[0], mediaType: acquired.descriptor.media === "audio" ? "audio" as const : "video" as const, screenshotAuthorized: acquired.descriptor.kind === "local" || acquired.descriptor.kind === "baidu" } : undefined);
      if (!media) return { transcript: subtitleTranscript ?? [] as TranscriptSegment[], files: [] };
      const ready = path.join(targetDir, ".mscs-transcribe-ready"); await removeOwnedDirectory(targetDir, ready);
      const prepared = await (dependencies.mediaProcessorFactory?.(signal) ?? new MediaProcessor({ signal })).prepare(media.path, targetDir); const generatedRoot = path.dirname(prepared.audioPath);
      await renameDirectoryWithRetry(generatedRoot, ready, { signal });
      const audioPath = path.join(ready, path.relative(generatedRoot, prepared.audioPath)); const candidates = [];
      for (let index = 0; index < prepared.candidates.length; index += 1) {
        const candidate = prepared.candidates[index]!; const current = path.join(ready, path.relative(generatedRoot, candidate.path)); const renamed = path.join(path.dirname(current), `${candidate.timestampMs}-${index}.jpg`); await rename(current, renamed); candidates.push({ ...candidate, path: renamed });
      }
      try {
        if (subtitleTranscript) return { transcript: subtitleTranscript, files: [audioPath, ...candidates.map((candidate) => candidate.path)] };
        const provider = dependencies.transcriptionProvider ?? createTranscriptionProvider({ ...(transcription() as unknown as Parameters<typeof createTranscriptionProvider>[0]), wordTimestamps: config.processing.transcription.wordTimestamps !== "disabled" }); const transcript = await provider.transcribe({ mediaPath: audioPath, signal });
        return { transcript, files: [audioPath, ...candidates.map((candidate) => candidate.path)] };
      } catch (error) { await removeOwnedDirectory(targetDir, ready); throw error; }
    },
    async analyze({ targetDir, signal, acquired, request }) {
      const media = acquired.artifacts?.find((artifact) => artifact.kind === "media") ?? (!acquired.artifacts && acquired.files[0] ? { kind: "media" as const, screenshotAuthorized: acquired.descriptor.kind === "local" || acquired.descriptor.kind === "baidu" } : undefined);
      if (!media?.screenshotAuthorized) return { frames: [] as FrameEvidence[], files: [] };
      if (request.screenshots.policy === "none" || request.screenshots.maxCount === 0) return { frames: [] as FrameEvidence[], files: [] };
      const frameDir = path.join(targetDir, ".mscs-transcribe-ready", "frames"); const names = await readdir(frameDir); const candidates = names.map((name) => { const match = /^(\d+)-\d+\.jpg$/i.exec(name); return match ? { path: path.join(frameDir, name), timestampMs: Number(match[1]) } : undefined; }).filter((item): item is { path: string; timestampMs: number } => item !== undefined).sort((a, b) => a.timestampMs - b.timestampMs).slice(0, request.screenshots.maxCount);
      if (!candidates.length) return { frames: [] as FrameEvidence[], files: [] };
      const provider = dependencies.visionProvider ?? createVisionProvider(vision() as unknown as Parameters<typeof createVisionProvider>[0]); return analyzeFramesWithProvider(candidates, targetDir, provider, signal);
    },
    async summarize({ source, request, acquired, transcript, frames, signal }) {
      const provider = dependencies.summaryProvider ?? createSummaryProvider(summary());
      const texts = acquired.artifacts?.filter((artifact) => artifact.kind === "text").map((artifact) => artifact.text) ?? [];
      const sourceParts = texts.length ? texts : acquired.text ? [acquired.text] : [];
      if (acquired.sourceContext) sourceParts.push(JSON.stringify({ sourceContext: acquired.sourceContext }));
      const sourceText = sourceParts.join("\n\n");
      const hasImageDocument = acquired.artifacts?.some(
        (artifact) => artifact.kind === "document" && artifact.format === "image",
      ) ?? false;
      const evidence = await buildEvidenceBundle({
        source,
        acquired,
        transcript,
        frames,
        signal,
        ...(hasImageDocument && config.processing.documents.imageOcr !== "disabled"
          ? { ocrEngine: dependencies.documentOcrEngine ?? createTesseractCliOcrEngine() }
          : {}),
      });
      const visual = selectVisualEvidence({
        source,
        request,
        frames,
        transcript,
        evidence,
        config: config.processing.visualRetrieval,
      });
      const result = await provider.summarize({
        source,
        transcript,
        frames: visual.frames,
        evidence: visual.evidence,
        ...(sourceText ? { sourceText } : {}),
        instructions: request.summaryInstructions,
        signal,
      });
      return {
        summary: visual.processingNote
          ? { ...result, processingNotes: [...(result.processingNotes ?? []), visual.processingNote] }
          : result,
        evidence: visual.evidence,
        ...(sourceText ? { sourceText } : {}),
      };
    },
    async publish({ source, request, summary: result, transcript, versionHash, signal }) { if (!output) throw new AppError({ code: "OBSIDIAN_DISABLED", retryable: false, publicMessage: "Obsidian publishing is disabled" }); return output.publish({ source, summary: result, signal }, { versionHash, transcriptReference: `${transcript.length} timestamped segments`, project: request.obsidian.project, tags: request.obsidian.tags }); },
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
  const config = loadConfig(configPath, environment); const database = openDatabase(config); const repository = new JobRepository(database); const collectionRepository = new CollectionRepository(database); const collections = new CollectionService(collectionRepository, repository); const runner = new SafeProcessRunner();
  const sourceConnectors = { ...connectors(config, environment, runner), ...(options.dependencies?.connectors ?? {}) }; const digestService = digest(config, repository, runner);
  const cache = new CacheManager({ cacheRoot: config.cacheRoot, repository });
  const service = new JobService({ repository, connectors: sourceConnectors, cleanup: { async cleanup(jobId) { const result = await cache.cleanupJob(jobId, []); return { deferredUntil: result.deferredUntil }; } }, ...(digestService ? { digest: digestService } : {}) });
  const workerId = options.worker?.workerId ?? `worker-${process.pid}`;
  const jobWorker = new JobWorker({ repository, snapshotRepository: collectionRepository, cacheRoot: config.cacheRoot, pipeline: pipeline(config, repository, sourceConnectors, options.dependencies), workerId, ...(options.worker?.retry ? { retry: options.worker.retry } : {}), ...(options.worker?.crashHook ? { crashHook: options.worker.crashHook } : {}), ...(options.worker?.leaseMs ? { leaseMs: options.worker.leaseMs } : {}) });
  const collectionOutput = config.connectors?.obsidian?.enabled === false ? undefined : createCollectionOutputAdapter({ vaultPath: config.obsidian.vaultPath, staging: true });
  const collectionResponses = lazyResponsesClient(lazyClient(config, "summary"));
  const collectionWorker = collectionOutput
    ? new CollectionWorker({
      repository: collectionRepository,
      distiller: new OpenAiSourceDistiller({
        client: collectionResponses,
        model: config.models.summary.model,
        providerFingerprint: `${config.models.summary.provider}:${config.models.summary.baseUrl ?? "https://api.openai.com/v1"}:${config.models.summary.model}`,
      }),
      synthesizer: new OpenAiCollectionSynthesizer({ client: collectionResponses, model: config.models.summary.model }),
      output: collectionOutput,
      candidateWriter: new SkillCandidateWriter({ vaultPath: config.obsidian.vaultPath, staging: true }),
      workerId: `${workerId}-collections`,
      ...(options.worker?.retry ? { retry: options.worker.retry } : {}),
      ...(options.worker?.leaseMs ? { leaseMs: options.worker.leaseMs } : {}),
    })
    : undefined;
  const worker: RunOnceWorker = collectionWorker ? new RoundRobinWorker([jobWorker, collectionWorker]) : jobWorker;
  return { service, worker, collections, ...(digestService ? { digest: digestService } : {}), close: () => database.close() };
}

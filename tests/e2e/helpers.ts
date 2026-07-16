import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { CacheManager } from "../../src/cache/manager.js";
import { openDatabase } from "../../src/db/database.js";
import type { FrameEvidence, SummaryResult, TranscriptSegment } from "../../src/domain/contracts.js";
import { JobRepository } from "../../src/jobs/repository.js";
import { JobService } from "../../src/jobs/service.js";
import { JobWorker, type WorkerPipeline } from "../../src/jobs/worker.js";
import { MediaProcessor } from "../../src/media/process.js";
import { createObsidianOutputAdapter } from "../../src/outputs/obsidian.js";
import { LocalFileConnector } from "../../src/sources/local/connector.js";

export const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0
  && spawnSync("ffprobe", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0;

export function generateSyntheticVideo(target: string): void {
  const inputs = ["#9b2226", "#005f73", "#ca6702", "#0a9396"].flatMap((color) => ["-f", "lavfi", "-i", `color=c=${color}:s=640x360:d=5`]);
  const font = [process.env.WINDIR ? path.join(process.env.WINDIR, "Fonts", "arial.ttf") : "", process.env.SystemRoot ? path.join(process.env.SystemRoot, "Fonts", "arial.ttf") : "", "C:\\Windows\\Fonts\\arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((candidate) => candidate && existsSync(candidate));
  if (!font) throw new Error("No test font is available for the synthetic captions");
  const ffmpegFont = font.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "$1\\:").replaceAll("'", "\\'");
  const captions = ["Collect", "Verify", "Connect", "Deliver"].map((text, index) => `[${index}:v]drawtext=fontfile='${ffmpegFont}':text='${text}':fontcolor=white:fontsize=52:x=(w-text_w)/2:y=(h-text_h)/2[v${index}]`).join(";");
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...inputs, "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-filter_complex", `${captions};[v0][v1][v2][v3]concat=n=4:v=1:a=0[outv]`, "-map", "[outv]", "-map", "4:a", "-t", "20", "-c:v", "mpeg4", "-q:v", "4", "-c:a", "aac", "-shortest", target], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`FFmpeg synthetic fixture failed: ${result.stderr.slice(-1000)}`);
}

export function e2eFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-e2e-")); const cacheRoot = path.join(root, "cache"); const vault = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vault);
  const sourcePath = path.join(root, "synthetic-20s.mp4"); generateSyntheticVideo(sourcePath);
  const database = openDatabase(path.join(root, "jobs.sqlite")); const repository = new JobRepository(database); const connector = new LocalFileConnector(); const output = createObsidianOutputAdapter({ vaultPath: vault }); const cache = new CacheManager({ cacheRoot, repository }); const calls: string[] = [];
  const transcript: TranscriptSegment[] = [
    { startMs: 0, endMs: 4_999, text: "Collect authorized source material." },
    { startMs: 5_000, endMs: 9_999, text: "Verify claims against timestamped evidence." },
    { startMs: 10_000, endMs: 14_999, text: "Connect topic cards with bidirectional links." },
    { startMs: 15_000, endMs: 19_999, text: "Deliver the next morning digest." },
  ];
  const pipeline: WorkerPipeline = {
    async acquire({ sourceLocator, targetDir, signal }) { calls.push("acquire"); return connector.acquire({ source: sourceLocator, signal }, targetDir); },
    async transcribe() { calls.push("transcribe"); return { transcript, files: [] }; },
    async analyze({ acquired, targetDir, signal }) {
      calls.push("analyze"); const prepared = await new MediaProcessor({ signal, annotateCandidate: false }).prepare(acquired.files[0]!, targetDir);
      const frames: FrameEvidence[] = prepared.candidates.slice(0, 3).map((frame) => ({ timestampMs: frame.timestampMs, path: frame.path, score: 1, ocrText: "synthetic caption", reason: ["synthetic scene change"] }));
      if (!frames.length) throw new Error("Synthetic fixture produced no frames"); return { frames, files: [prepared.audioPath, ...prepared.candidates.map((frame) => frame.path)] };
    },
    async summarize({ frames }) {
      calls.push("summarize"); const evidence = [{ timestampMs: frames[0]!.timestampMs, framePath: frames[0]!.path }];
      return { abstract: "A four-stage workflow collects, verifies, connects, and delivers summarized knowledge.", abstractEvidence: evidence, sections: [{ title: "Workflow", body: "Use authorized inputs, retain evidence, and deliver on schedule.", evidence }], cards: [
        { slug: "evidence-first", title: "Evidence First", summary: "Keep timestamped evidence.", body: "Verify generated claims against retained evidence.", links: ["linked-knowledge"], provenance: "extracted", evidence },
        { slug: "linked-knowledge", title: "Linked Knowledge", summary: "Connect related cards.", body: "Use bidirectional topic links for navigation.", links: [], provenance: "inferred", evidence },
      ] } satisfies SummaryResult;
    },
    async publish({ source, summary, transcript: segments, versionHash, signal }) { calls.push("publish"); return output.publish({ source, summary, signal }, { versionHash, transcriptReference: `${segments.length} deterministic timestamped segments` }); },
    async cleanup({ jobId, retainedPaths }) { calls.push("cleanup"); await cache.cleanupJob(jobId, retainedPaths); },
  };
  const service = new JobService({ repository, connectors: { local: connector }, cleanup: { async cleanup(jobId) { const result = await cache.cleanupJob(jobId, []); return { deferredUntil: result.deferredUntil }; } } });
  const request = { summaryInstructions: "Create a complete summary and linked cards", obsidian: { project: "Inbox", tags: ["e2e"] }, screenshots: { policy: "key" as const, maxCount: 3 } };
  return { root, cacheRoot, vault, sourcePath, database, repository, connector, pipeline, service, request, calls, worker: () => new JobWorker({ repository, cacheRoot, pipeline, workerId: "e2e-worker", retry: { maxAttempts: 2, baseDelayMs: 1 } }) };
}

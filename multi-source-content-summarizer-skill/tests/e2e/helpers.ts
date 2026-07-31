import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SummaryResult, VisionProvider } from "../../src/domain/contracts.js";
import type { DefaultRuntimeOptions } from "../../src/runtime/default.js";
import { createMscsRuntime } from "../../src/runtime/default.js";
import { LocalFileConnector } from "../../src/sources/local/connector.js";

export const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0
  && spawnSync("ffprobe", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0;

export function generateSyntheticVideo(target: string): void {
  const inputs = ["#9b2226", "#005f73", "#ca6702", "#0a9396"].flatMap((color) => ["-f", "lavfi", "-i", `color=c=${color}:s=640x360:d=5`]);
  const font = [process.env.WINDIR ? path.join(process.env.WINDIR, "Fonts", "arial.ttf") : "", process.env.SystemRoot ? path.join(process.env.SystemRoot, "Fonts", "arial.ttf") : "", "C:\\Windows\\Fonts\\arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((candidate) => candidate && existsSync(candidate));
  if (!font) throw new Error("No test font is available for the synthetic captions");
  const ffmpegFont = font.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "$1\\:").replaceAll("'", "\\'");
  const captions = ["Collect", "Verify", "Connect", "Deliver"].map((text, index) => `[${index}:v]drawtext=fontfile='${ffmpegFont}':text='${text}':fontcolor=white:fontsize=52:x=(w-text_w)/2:y=(h-text_h)/2[v${index}]`).join(";");
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...inputs, "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-filter_complex", `${captions};[v0][v1][v2][v3]concat=n=4:v=1:a=0[outv]`, "-map", "[outv]", "-map", "4:a", "-t", "20", "-c:v", "mpeg4", "-q:v", "4", "-c:a", "aac", "-shortest", target], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`FFmpeg synthetic fixture failed: ${result.stderr.slice(-1000)}`);
}

export async function e2eFixture(worker: DefaultRuntimeOptions["worker"] = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-e2e-")); const cacheRoot = path.join(root, "cache"); const vault = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vault);
  const sourcePath = path.join(root, "synthetic-20s.mp4"); generateSyntheticVideo(sourcePath);
  writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vault)}`, "models:", "  transcription: { provider: openai, model: deterministic }", "  vision: { provider: openai, model: deterministic }", "  summary: { provider: openai, model: deterministic }", "connectors:", "  obsidian: { enabled: true }", "  feishu: { enabled: false }", ""].join("\n"));
  const calls: string[] = [];
  const transcriptionProvider = { async transcribe() { calls.push("transcribe"); return [{ startMs: 0, endMs: 19_999, text: "Collect, verify, connect, and deliver knowledge.", speaker: "SPEAKER_01" }]; } };
  const visionProvider: VisionProvider = { async analyze({ targetDir }) { const names = (await (await import("node:fs/promises")).readdir(targetDir)).sort(); calls.push(`analyze:${names.length}`); return names.map((name) => ({ timestampMs: Number.parseInt(name), path: path.join(targetDir, name), score: 1, ocrText: "synthetic caption", reason: ["synthetic scene change"] })); } };
  const summaryProvider = { async summarize({ frames, instructions }: Parameters<NonNullable<DefaultRuntimeOptions["dependencies"]>["summaryProvider"]["summarize"]>[0]) { calls.push(`summarize:${instructions}`); const evidence = [{ timestampMs: 0, endTimestampMs: 19_999, speaker: "SPEAKER_01", sourceQuote: "Collect, verify, connect, and deliver knowledge." }, { timestampMs: frames[0]!.timestampMs, framePath: frames[0]!.path }]; return { abstract: "A four-stage workflow collects, verifies, connects, and delivers summarized knowledge.", abstractEvidence: evidence, sections: [{ title: "Workflow", body: "Use authorized inputs, retain evidence, and deliver on schedule.", evidence }], cards: [{ slug: "evidence-first", title: "Evidence First", summary: "Keep timestamped evidence.", body: "Verify generated claims against retained evidence.", links: ["linked-knowledge"], provenance: "extracted", evidence }, { slug: "linked-knowledge", title: "Linked Knowledge", summary: "Connect related cards.", body: "Use bidirectional topic links for navigation.", links: [], provenance: "inferred", evidence }] } satisfies SummaryResult; } };
  const local = new LocalFileConnector(); const dependencies = { transcriptionProvider, visionProvider, summaryProvider, connectors: { local: { async inspect(input: Parameters<LocalFileConnector["inspect"]>[0]) { calls.push("inspect"); return local.inspect(input); }, async acquire(input: Parameters<LocalFileConnector["acquire"]>[0], targetDir: string) { calls.push("acquire"); return local.acquire(input, targetDir); } } } };
  const runtime = await createMscsRuntime({ cwd: root, environment: {}, dependencies, worker: { workerId: "e2e-worker", retry: { maxAttempts: 2, baseDelayMs: 1 }, ...worker } });
  const request = { summaryInstructions: "Create a complete summary and linked cards", obsidian: { project: "Inbox", tags: ["e2e"] }, screenshots: { policy: "key" as const, maxCount: 3 } };
  return { root, cacheRoot, vault, sourcePath, runtime, dependencies, request, calls };
}

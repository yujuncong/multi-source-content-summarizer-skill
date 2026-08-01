import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { trustedRuntimeModuleUrl } from "../../src/bin/runtime-module.js";
import { analyzeFramesWithProvider } from "../../src/runtime/default.js";
import { BaiduConnector } from "../../src/sources/baidu/connector.js";

describe("turnkey runtime", () => {
  it("preserves real candidate timestamps through the configured vision provider", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-vision-")); const first = path.join(root, "scene-a.jpg"); const second = path.join(root, "scene-b.jpg"); writeFileSync(first, "a"); writeFileSync(second, "b"); let received = "";
    const result = await analyzeFramesWithProvider([{ path: first, timestampMs: 1_234 }, { path: second, timestampMs: 17_890 }], root, { async analyze({ targetDir }) { received = targetDir; return readdirSync(targetDir).sort().map((name) => ({ timestampMs: Number.parseInt(name), path: path.join(targetDir, name), score: 1, ocrText: name, reason: ["vision"] })); } }, new AbortController().signal);

    expect(readdirSync(received).sort()).toEqual(["1234.jpg", "17890.jpg"]); expect(result.frames.map((frame) => frame.timestampMs)).toEqual([1_234, 17_890]); expect(result.files).toEqual(result.frames.map((frame) => frame.path));
  });

  it("removes vision copies when the provider fails and never feeds old staging into a retry", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-vision-fail-")); const frame = path.join(root, "frame.jpg"); writeFileSync(frame, "frame");
    await expect(analyzeFramesWithProvider([{ path: frame, timestampMs: 9_876 }], root, { async analyze() { throw new Error("vision failed"); } }, new AbortController().signal)).rejects.toThrow("vision failed");
    expect(readdirSync(root).filter((name) => name.startsWith(".vision-input-"))).toEqual([]);
    let names: string[] = []; await analyzeFramesWithProvider([{ path: frame, timestampMs: 9_876 }], root, { async analyze({ targetDir }) { names = readdirSync(targetDir); return []; } }, new AbortController().signal);
    expect(names).toEqual(["9876.jpg"]);
  });

  it("uses the bundled runtime when MSCS_RUNTIME_MODULE is not set", async () => {
    const url = await trustedRuntimeModuleUrl(undefined);

    expect(fileURLToPath(url)).toMatch(/[\\/]src[\\/]runtime[\\/]default\.(?:ts|js)$/);
    await expect(import(url)).resolves.toHaveProperty("createMscsRuntime");
  });

  it("constructs the bundled service and worker from a setup-compatible local config without contacting external services", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-"));
    const cacheRoot = path.join(root, "cache");
    const vaultPath = path.join(root, "vault");
    mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [
      `cacheRoot: ${JSON.stringify(cacheRoot)}`,
      "obsidian:",
      `  vaultPath: ${JSON.stringify(vaultPath)}`,
      "models:",
      "  transcription: { provider: openai, model: transcription-test }",
      "  vision: { provider: openai, model: vision-test }",
      "  summary: { provider: openai, model: summary-test }",
      "connectors:",
      "  baidu: { enabled: false }",
      "  x: { enabled: false }",
      "  bilibili: { enabled: false }",
      "  obsidian: { enabled: true }",
      "  feishu: { enabled: false }",
      "",
    ].join("\n"));

    const { createMscsRuntime } = await import("../../src/runtime/default.js");
    const runtime = await createMscsRuntime({ cwd: root, environment: {} });

    expect(runtime.service).toBeDefined();
    expect(runtime.worker).toBeDefined();
    expect(runtime.collections).toBeDefined();
    expect(runtime.digest).toBeUndefined();
    runtime.close();
  });

  it("runs quoted web content through injected provider boundaries and consumes per-job instructions and Obsidian routing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-web-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const quoted = "A durable exact quote"; let instructions = ""; let receivedEvidence = false;
    const descriptor = { kind: "web" as const, contentId: "article", title: "Article", canonicalUrl: "https://example.com/article", canProcess: true, media: "text" as const };
    const { createMscsRuntime } = await import("../../src/runtime/default.js");
    const runtime = await createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { web: { async inspect() { return descriptor; }, async acquire() { return { descriptor, files: [], text: quoted, artifacts: [{ kind: "text" as const, text: quoted, provenance: "web" as const }] }; } } },
      summaryProvider: { async summarize(input) { instructions = input.instructions ?? ""; receivedEvidence = input.evidence?.items.some((item) => item.text === quoted) ?? false; expect(JSON.stringify(input.evidence)).not.toMatch(/[A-Za-z]:\\/); const evidence = [{ sourceQuote: quoted }]; return { abstract: "Web summary", abstractEvidence: evidence, sections: [], cards: [] }; } },
    } });
    const request = { summaryInstructions: "Focus on durable decisions", obsidian: { project: "Research", tags: ["web", "evidence"] }, screenshots: { policy: "none" as const, maxCount: 0 } };
    const job = await runtime.service.create("web", "https://example.com/article", request, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal);
    expect(runtime.service.get(job.id)).toMatchObject({ state: "completed" }); expect(instructions).toBe(request.summaryInstructions); expect(receivedEvidence).toBe(true);
    const sources = path.join(vaultPath, "_staging", "Research", "Sources"); const sourceNote = path.join(sources, readdirSync(sources).find((name) => name.endsWith(".md"))!);
    const note = readFileSync(sourceNote, "utf8"); expect(note).toContain("tags:"); expect(note).toContain("evidence"); expect(note).toContain(quoted); runtime.close();
  });

  it("uses Bilibili subtitles for transcription while preparing requested public media for key screenshots", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-subs-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const descriptor = { kind: "bilibili" as const, contentId: "BV1xx411c7mD", title: "Subtitle", canonicalUrl: "https://www.bilibili.com/video/BV1xx411c7mD", canProcess: true, media: "video" as const }; let mediaCalls = 0; let transcriptionCalls = 0; let visionPath = "";
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { bilibili: { async inspect() { return descriptor; }, async acquire(input, targetDir) { expect(input.intent).toEqual({ screenshots: { requested: true, maxCount: 3 } }); const subtitle = path.join(targetDir, "source.vtt"); const media = path.join(targetDir, "source.mp4"); writeFileSync(subtitle, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nsubtitle evidence\n"); writeFileSync(media, "video"); return { descriptor, files: [subtitle, media], artifacts: [{ kind: "timed-subtitles" as const, path: subtitle, format: "vtt" as const, provenance: "platform" as const }, { kind: "media" as const, path: media, mediaType: "video" as const, screenshotAuthorized: true }] }; } } },
      mediaProcessorFactory: () => ({ async prepare(_input, targetDir) { mediaCalls += 1; const generated = path.join(targetDir, ".media-bili-evidence"); const frameDir = path.join(generated, "frames"); mkdirSync(frameDir, { recursive: true }); const audioPath = path.join(generated, "audio.wav"); const frame = path.join(frameDir, "scene.jpg"); writeFileSync(audioPath, "unused-audio"); writeFileSync(frame, "frame"); return { audioPath, durationMs: 2_000, candidates: [{ timestampMs: 1_500, path: frame, sceneScore: 1, sharpness: 1, brightness: 0.5, perceptualHash: "x", ocrText: "slide" }], warnings: [] }; } }),
      transcriptionProvider: { async transcribe() { transcriptionCalls += 1; throw new Error("subtitle path must not call audio transcription"); } },
      visionProvider: { async analyze({ targetDir }) { const name = readdirSync(targetDir).find((item) => item.endsWith(".jpg"))!; visionPath = path.join(targetDir, name); return [{ timestampMs: Number.parseInt(name), path: visionPath, score: 1, ocrText: "slide", reason: ["key"] }]; } },
      summaryProvider: { async summarize({ transcript, frames }) { expect(transcript).toEqual([{ startMs: 1_000, endMs: 2_000, text: "subtitle evidence" }]); expect(frames).toEqual([expect.objectContaining({ timestampMs: 1_500, path: visionPath })]); return { abstract: "Subtitle summary", abstractEvidence: [{ timestampMs: 1_500, sourceQuote: "subtitle evidence" }, { timestampMs: 1_500, framePath: visionPath }], sections: [], cards: [] }; } },
    } });
    const request = { summaryInstructions: "x", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "key" as const, maxCount: 3 } }; const job = await runtime.service.create("bilibili", descriptor.canonicalUrl, request, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal);
    expect(runtime.service.get(job.id)).toMatchObject({ state: "completed" }); expect(mediaCalls).toBe(1); expect(transcriptionCalls).toBe(0); expect(visionPath).toMatch(/[\\/]\.vision-input-[^\\/]+[\\/]1500\.jpg$/); runtime.close();
  });

  it("passes only the highest-ranked visual evidence to a required visual summary", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-visual-retrieval-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [
      `cacheRoot: ${JSON.stringify(cacheRoot)}`,
      "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`,
      "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }",
      "processing:", "  visualRetrieval: { maxEntries: 20, maxResults: 1, intentTerms: [chart] }",
      "connectors:", "  obsidian: { enabled: true }", "",
    ].join("\n"));
    const descriptor = { kind: "local" as const, contentId: "visual", title: "visual.mp4", canonicalUrl: "https://local.invalid/visual", canProcess: true, media: "video" as const };
    let summaryFrames: number[] = []; let summaryVisualTimes: number[] = [];
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { local: { async inspect() { return descriptor; }, async acquire(_input, targetDir) { const media = path.join(targetDir, "input.mp4"); writeFileSync(media, "video"); return { descriptor, files: [media], artifacts: [{ kind: "media" as const, path: media, mediaType: "video" as const, screenshotAuthorized: true }] }; } } },
      mediaProcessorFactory: () => ({ async prepare(_input, targetDir) { const generated = path.join(targetDir, ".media-visual"); const frameDir = path.join(generated, "frames"); mkdirSync(frameDir, { recursive: true }); const audioPath = path.join(generated, "audio.wav"); const first = path.join(frameDir, "first.jpg"); const second = path.join(frameDir, "second.jpg"); writeFileSync(audioPath, "audio"); writeFileSync(first, "first"); writeFileSync(second, "second"); return { audioPath, durationMs: 50_000, candidates: [{ timestampMs: 12_000, path: first, sceneScore: 1, sharpness: 1, brightness: 0.5, perceptualHash: "a", ocrText: "" }, { timestampMs: 44_000, path: second, sceneScore: 1, sharpness: 1, brightness: 0.5, perceptualHash: "b", ocrText: "" }], warnings: [] }; } }),
      transcriptionProvider: { async transcribe() { return [{ startMs: 10_000, endMs: 14_000, text: "Click export to save the chart." }, { startMs: 42_000, endMs: 46_000, text: "The export chart confirms the monthly result." }]; } },
      visionProvider: { async analyze({ targetDir }) { return readdirSync(targetDir).sort().map((name) => ({ timestampMs: Number.parseInt(name), path: path.join(targetDir, name), score: 1, ocrText: Number.parseInt(name) === 12_000 ? "Export chart" : "Monthly metrics", reason: ["key"] })); } },
      summaryProvider: { async summarize(input) { summaryFrames = input.frames.map((frame) => frame.timestampMs); summaryVisualTimes = input.evidence!.items.filter((item) => (item.kind === "frame" || item.kind === "ocr") && item.locator.type === "media").map((item) => item.locator.startMs); const evidenceId = input.evidence!.items[0]!.id; return { abstract: "Visual summary", abstractEvidence: [{ evidenceId }], sections: [], cards: [] }; } },
      outputAdapter: { async publish() { return { sourceNote: path.join(vaultPath, "source.md"), cards: [], retainedAttachments: [], verified: true }; } },
    } });
    try {
      const job = await runtime.service.create("local", "visual", { summaryInstructions: "Explain the visual workflow", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "key", maxCount: 2 }, visualRetrieval: { mode: "required", query: "export chart" } }, new AbortController().signal);
      await runtime.worker.runOnce(new AbortController().signal);
      expect(runtime.service.get(job.id)).toMatchObject({ state: "completed" });
      expect(summaryFrames).toEqual([12_000]);
      expect(summaryVisualTimes).toEqual([12_000, 12_000]);
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("completes Baidu text acquisition through bundled runtime and verified Obsidian publication", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-baidu-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const file = { fsId: 77, path: "/private/ai-note.txt", name: "ai-note.txt", size: 20 };
    const connector = new BaiduConnector({ client: { findFile: async () => file, listDirectory: async () => [file], download: async (_file: unknown, targetDir: string) => { const target = path.join(targetDir, "ai-note.txt"); writeFileSync(target, "Baidu note evidence"); return target; } } as never });
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: { connectors: { baidu: connector }, summaryProvider: { async summarize({ sourceText, frames }) { expect(sourceText).toContain("Baidu note evidence"); expect(frames).toEqual([]); return { abstract: "Baidu summary", abstractEvidence: [{ sourceQuote: "Baidu note evidence" }], sections: [], cards: [] }; } } } });
    const request = { summaryInstructions: "x", obsidian: { project: "Baidu", tags: [] }, screenshots: { policy: "key" as const, maxCount: 3 } }; const job = await runtime.service.create("baidu", "baidu:file:77", request, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal);
    expect(runtime.service.get(job.id)).toMatchObject({ state: "completed", source: { canonicalUrl: "https://pan.baidu.com/disk/main" } }); const notes = path.join(vaultPath, "_staging", "Baidu", "Sources"); expect(readFileSync(path.join(notes, readdirSync(notes)[0]!), "utf8")).toContain("https://pan.baidu.com/disk/main"); runtime.close();
  });

  it("passes bounded X media metadata to summary only as untrusted metadata-only source context", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-x-meta-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath); writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const descriptor = { kind: "x" as const, contentId: "123", title: "post", canonicalUrl: "https://x.com/i/status/123", canProcess: true, media: "mixed" as const }; const text = "root author text";
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: { connectors: { x: { async inspect() { return descriptor; }, async acquire() { return { descriptor, files: [], text, artifacts: [{ kind: "text" as const, text, provenance: "platform-api" as const }], sourceContext: { mediaAcquisition: "metadata-only" as const, media: [{ mediaKey: "3_1", type: "photo", url: "https://pbs.twimg.com/a.jpg" }] } }; } } }, summaryProvider: { async summarize({ sourceText }) { expect(sourceText).toContain("root author text"); expect(sourceText).toContain("metadata-only"); expect(sourceText).toContain("3_1"); return { abstract: "X summary", abstractEvidence: [{ sourceQuote: "root author text" }], sections: [], cards: [] }; } } } });
    const job = await runtime.service.create("x", descriptor.canonicalUrl, { summaryInstructions: "x", obsidian: { project: "X", tags: [] }, screenshots: { policy: "none", maxCount: 0 } }, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal); expect(runtime.service.get(job.id).state).toBe("completed"); runtime.close();
  });

  it("removes owned media staging when transcription provider fails before artifact registration", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-failure-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const descriptor = { kind: "local" as const, contentId: "safe", title: "safe.mp4", canonicalUrl: "https://local.invalid/safe", canProcess: true, media: "video" as const };
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { local: { async inspect() { return descriptor; }, async acquire(_input, targetDir) { const file = path.join(targetDir, "input.mp4"); writeFileSync(file, "input"); return { descriptor, files: [file] }; } } },
      mediaProcessorFactory: () => ({ async prepare(_input, targetDir) { const generated = path.join(targetDir, ".media-ready-fake"); const frames = path.join(generated, "frames"); mkdirSync(frames, { recursive: true }); const audioPath = path.join(generated, "audio.wav"); const frame = path.join(frames, "scene.jpg"); writeFileSync(audioPath, "audio"); writeFileSync(frame, "frame"); return { audioPath, durationMs: 1, candidates: [{ timestampMs: 777, path: frame, sceneScore: 1, sharpness: 1, brightness: 0.5, perceptualHash: "0", ocrText: "" }], warnings: [] }; } }),
      transcriptionProvider: { async transcribe() { throw new Error("provider failed"); } },
    } });
    const request = { summaryInstructions: "x", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "none" as const, maxCount: 0 } }; const job = await runtime.service.create("local", "safe", request, new AbortController().signal);
    await expect(runtime.worker.runOnce(new AbortController().signal)).rejects.toMatchObject({ code: "JOB_STAGE_FAILED" });
    expect(readdirSync(path.join(cacheRoot, job.id))).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(?:\.media|\.mscs-transcribe)/)])); runtime.close();
  });

  it("does not invoke vision or retain screenshots when screenshot policy is none", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-none-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const descriptor = { kind: "local" as const, contentId: "none", title: "none.mp4", canonicalUrl: "https://local.invalid/none", canProcess: true, media: "video" as const }; let visionCalls = 0;
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { local: { async inspect() { return descriptor; }, async acquire(_input, targetDir) { const file = path.join(targetDir, "input.mp4"); writeFileSync(file, "input"); return { descriptor, files: [file] }; } } },
      mediaProcessorFactory: () => ({ async prepare(_input, targetDir) { const generated = path.join(targetDir, ".media-ready-none"); const frames = path.join(generated, "frames"); mkdirSync(frames, { recursive: true }); const audioPath = path.join(generated, "audio.wav"); const frame = path.join(frames, "scene.jpg"); writeFileSync(audioPath, "audio"); writeFileSync(frame, "frame"); return { audioPath, durationMs: 1_000, candidates: [{ timestampMs: 500, path: frame, sceneScore: 1, sharpness: 1, brightness: 0.5, perceptualHash: "0", ocrText: "" }], warnings: [] }; } }),
      transcriptionProvider: { async transcribe() { return [{ startMs: 0, endMs: 1_000, text: "spoken evidence" }]; } }, visionProvider: { async analyze() { visionCalls++; return []; } },
      summaryProvider: { async summarize() { return { abstract: "No screenshots", abstractEvidence: [{ timestampMs: 500, sourceQuote: "spoken evidence" }], sections: [], cards: [] }; } },
    } });
    const request = { summaryInstructions: "x", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "none" as const, maxCount: 0 } }; const job = await runtime.service.create("local", "none", request, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal);
    expect(visionCalls).toBe(0); expect(runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" }); const attachments = path.join(vaultPath, "_staging", "Inbox", "attachments"); expect(readdirSync(attachments)).toEqual([]); runtime.close();
  });

  it("skips vision configuration for audio with zero frame candidates", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-audio-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const descriptor = { kind: "local" as const, contentId: "audio", title: "audio.mp3", canonicalUrl: "https://local.invalid/audio", canProcess: true, media: "audio" as const };
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { local: { async inspect() { return descriptor; }, async acquire(_input, targetDir) { const file = path.join(targetDir, "input.mp3"); writeFileSync(file, "input"); return { descriptor, files: [file] }; } } },
      mediaProcessorFactory: () => ({ async prepare(_input, targetDir) { const generated = path.join(targetDir, ".media-ready-audio"); mkdirSync(path.join(generated, "frames"), { recursive: true }); const audioPath = path.join(generated, "audio.wav"); writeFileSync(audioPath, "audio"); return { audioPath, durationMs: 1_000, candidates: [], warnings: [] }; } }),
      transcriptionProvider: { async transcribe() { return [{ startMs: 0, endMs: 1_000, text: "audio evidence" }]; } },
      summaryProvider: { async summarize({ frames }) { expect(frames).toEqual([]); return { abstract: "Audio summary", abstractEvidence: [{ timestampMs: 500, sourceQuote: "audio evidence" }], sections: [], cards: [] }; } },
    } });
    const request = { summaryInstructions: "Summarize audio", obsidian: { project: "Inbox", tags: ["audio"] }, screenshots: { policy: "key" as const, maxCount: 3 } }; const job = await runtime.service.create("local", "audio", request, new AbortController().signal);
    await runtime.worker.runOnce(new AbortController().signal);
    expect(runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" }); runtime.close();
  });

  it("does not invoke document OCR when image OCR is explicitly disabled", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-image-ocr-disabled-"));
    const cacheRoot = path.join(root, "cache");
    const vaultPath = path.join(root, "vault");
    mkdirSync(cacheRoot);
    mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [
      `cacheRoot: ${JSON.stringify(cacheRoot)}`,
      "obsidian:",
      `  vaultPath: ${JSON.stringify(vaultPath)}`,
      "models:",
      "  transcription: { provider: openai, model: t }",
      "  vision: { provider: openai, model: v }",
      "  summary: { provider: openai, model: s }",
      "processing:",
      "  documents: { provider: builtin, complexLayoutFallback: disabled, imageOcr: disabled }",
      "  transcription: { wordTimestamps: optional, diarization: disabled }",
      "connectors:",
      "  obsidian: { enabled: true }",
      "",
    ].join("\n"));
    const descriptor = {
      kind: "local" as const,
      contentId: "image-source",
      title: "scan.png",
      canonicalUrl: "https://local.invalid/image-source",
      canProcess: true,
      media: "text" as const,
    };
    let ocrCalls = 0;
    const runtime = await (await import("../../src/runtime/default.js")).createMscsRuntime({
      cwd: root,
      environment: {},
      dependencies: {
        connectors: {
          local: {
            async inspect() { return descriptor; },
            async acquire(_input, targetDir) {
              const imagePath = path.join(targetDir, "local-source.png");
              writeFileSync(imagePath, "scan");
              return {
                descriptor,
                files: [imagePath],
                artifacts: [{
                  kind: "document" as const,
                  path: imagePath,
                  format: "image" as const,
                  provenance: "original" as const,
                  structure: {
                    format: "image" as const,
                    text: "",
                    blocks: [],
                    degraded: [{
                      code: "DOCUMENT_STRUCTURE_DEGRADED",
                      message: "Image text requires the optional OCR capability",
                    }],
                  },
                }],
              };
            },
          },
        },
        documentOcrEngine: {
          async recognize() {
            ocrCalls += 1;
            return { text: "must not run", confidence: 1 };
          },
        },
        summaryProvider: {
          async summarize({ evidence }) {
            const evidenceId = evidence!.items[0]!.id;
            return {
              abstract: "Scanned source",
              abstractEvidence: [{ evidenceId }],
              sections: [],
              cards: [],
            };
          },
        },
        outputAdapter: {
          async publish() {
            return {
              sourceNote: path.join(vaultPath, "source.md"),
              cards: [],
              retainedAttachments: [],
              verified: true,
            };
          },
        },
      },
    });
    try {
      const job = await runtime.service.create("local", "ignored", { summaryInstructions: "x", obsidian: { project: "Inbox", tags: [] }, screenshots: { policy: "none", maxCount: 0 } }, new AbortController().signal);
      await runtime.worker.runOnce(new AbortController().signal);
      expect(runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
      expect(ocrCalls).toBe(0);
    } finally {
      runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { trustedRuntimeModuleUrl } from "../../src/bin/runtime-module.js";
import { analyzeFramesWithProvider } from "../../src/runtime/default.js";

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
    expect(runtime.digest).toBeUndefined();
    runtime.close();
  });

  it("runs quoted web content through injected provider boundaries and consumes per-job instructions and Obsidian routing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-runtime-web-")); const cacheRoot = path.join(root, "cache"); const vaultPath = path.join(root, "vault"); mkdirSync(cacheRoot); mkdirSync(vaultPath);
    writeFileSync(path.join(root, "mscs.config.yaml"), [`cacheRoot: ${JSON.stringify(cacheRoot)}`, "obsidian:", `  vaultPath: ${JSON.stringify(vaultPath)}`, "models:", "  transcription: { provider: openai, model: t }", "  vision: { provider: openai, model: v }", "  summary: { provider: openai, model: s }", "connectors:", "  obsidian: { enabled: true }", ""].join("\n"));
    const quoted = "A durable exact quote"; let instructions = "";
    const descriptor = { kind: "web" as const, contentId: "article", title: "Article", canonicalUrl: "https://example.com/article", canProcess: true, media: "text" as const };
    const { createMscsRuntime } = await import("../../src/runtime/default.js");
    const runtime = await createMscsRuntime({ cwd: root, environment: {}, dependencies: {
      connectors: { web: { async inspect() { return descriptor; }, async acquire() { return { descriptor, files: [], text: quoted }; } } },
      summaryProvider: { async summarize(input) { instructions = input.instructions ?? ""; const evidence = [{ sourceQuote: quoted }]; return { abstract: "Web summary", abstractEvidence: evidence, sections: [], cards: [] }; } },
    } });
    const request = { summaryInstructions: "Focus on durable decisions", obsidian: { project: "Research", tags: ["web", "evidence"] }, screenshots: { policy: "none" as const, maxCount: 0 } };
    const job = await runtime.service.create("web", "https://example.com/article", request, new AbortController().signal); await runtime.worker.runOnce(new AbortController().signal);
    expect(runtime.service.get(job.id)).toMatchObject({ state: "completed" }); expect(instructions).toBe(request.summaryInstructions);
    const sources = path.join(vaultPath, "_staging", "Research", "Sources"); const sourceNote = path.join(sources, readdirSync(sources).find((name) => name.endsWith(".md"))!);
    const note = readFileSync(sourceNote, "utf8"); expect(note).toContain("tags:"); expect(note).toContain("evidence"); expect(note).toContain(quoted); runtime.close();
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
});

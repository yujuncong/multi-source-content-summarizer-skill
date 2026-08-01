import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSystemDoctorProbes,
  formatDoctorReport,
  runDoctor,
  type DoctorConfig,
  type DoctorProbes,
} from "../../src/cli/doctor.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function configWithSecret(secret: string): DoctorConfig {
  return {
    models: {
      transcription: { provider: "openai", model: "whisper-1" },
      vision: { provider: "openai", model: "gpt-4.1-mini" },
      summary: { provider: "openai", model: "gpt-4.1" },
    },
    connectors: {
      x: { enabled: true, authMode: "bearer" },
      baidu: { enabled: false },
    },
    secrets: { xUserAccessToken: secret },
  };
}

function fakeProbes(): DoctorProbes {
  return {
    async binary(binary, args, options) {
      return { ok: binary !== "yt-dlp", message: `${binary}:${args.join(" ")}:${String(options.shell)}` };
    },
    async model(_selection, capability) {
      return { ok: capability !== "vision", verified: capability === "transcription", message: "probe detail" };
    },
    async api(request) {
      return { ok: request.service === "x", message: "sk-visible" };
    },
    async feishuAppBot() {
      return { ok: true, verified: true };
    },
    async vault() {
      return { ok: true };
    },
  };
}

describe("runDoctor", () => {
  it("reports safe processing capabilities without probing blocked external binaries", async () => {
    const probes = fakeProbes();
    probes.binary = vi.fn(async () => ({ ok: true, verified: true }));
    const report = await runDoctor({
      models: { transcription: { model: "a" }, vision: { model: "b" }, summary: { model: "c" } },
      connectors: {},
      processing: {
        documents: { provider: "builtin", complexLayoutFallback: "disabled", imageOcr: "optional" },
        transcription: { wordTimestamps: "optional", diarization: "disabled" },
      },
      secrets: {},
    }, probes);

    expect(report).toEqual(expect.arrayContaining([
      expect.objectContaining({ capability: "processing:documents:builtin", status: "available", verified: true }),
      expect.objectContaining({ capability: "processing:image-ocr", status: "available", verified: true }),
      expect.objectContaining({ capability: "processing:diarization", status: "disabled" }),
    ]));
    expect(probes.binary).not.toHaveBeenCalledWith("docling", expect.anything(), expect.anything(), expect.anything());
    expect(probes.binary).not.toHaveBeenCalledWith("whisperx", expect.anything(), expect.anything(), expect.anything());
  });

  it("reports bounded in-memory visual retrieval without requiring a VideoRAG service", async () => {
    const report = await runDoctor({
      models: { transcription: { model: "a" }, vision: { model: "b" }, summary: { model: "c" } },
      connectors: {},
      processing: {
        documents: { provider: "builtin", complexLayoutFallback: "disabled", imageOcr: "optional" },
        transcription: { wordTimestamps: "optional", diarization: "disabled" },
        visualRetrieval: { autoEnabled: true, maxEntries: 200, maxResults: 12, intentTerms: ["chart"] },
      },
      secrets: {},
    }, fakeProbes());

    expect(report).toContainEqual(expect.objectContaining({
      capability: "processing:visual-retrieval",
      status: "available",
      message: expect.stringContaining("200"),
    }));
  });

  it("always probes FFmpeg and ffprobe because the local media connector is bundled", async () => {
    const calls: string[] = []; const probes = fakeProbes(); probes.binary = async (binary) => { calls.push(binary); return { ok: true, verified: true }; };
    const report = await runDoctor({ models: { transcription: { model: "a" }, vision: { model: "b" }, summary: { model: "c" } }, connectors: {}, secrets: {} }, probes);
    expect(calls).toEqual(expect.arrayContaining(["ffmpeg", "ffprobe"]));
    expect(report.find((entry) => entry.capability === "binary:ffmpeg")).toMatchObject({ enabled: true, status: "available" });
    expect(report.find((entry) => entry.capability === "binary:yt-dlp")).toMatchObject({ enabled: false, status: "disabled" });
  });

  it("never includes raw secrets in JSON or human-readable output", async () => {
    const report = await runDoctor(configWithSecret("sk-visible"), fakeProbes());

    expect(JSON.stringify(report)).not.toContain("sk-visible");
    expect(formatDoctorReport(report)).not.toContain("sk-visible");
  });

  it("reports partial availability and does not probe disabled connectors", async () => {
    const report = await runDoctor(configWithSecret("safe-secret"), fakeProbes());

    expect(report.find((entry) => entry.capability === "model:vision")?.ok).toBe(false);
    expect(report.find((entry) => entry.capability === "binary:yt-dlp")?.ok).toBe(false);
    expect(report.find((entry) => entry.capability === "api:x")?.ok).toBe(true);
    expect(report.find((entry) => entry.capability === "api:baidu")).toMatchObject({ enabled: false, ok: false });
  });

  it("uses --version with shell disabled for binary probes", async () => {
    const calls: unknown[][] = [];
    const probes = createSystemDoctorProbes({
      async execFile(file, args, options) {
        calls.push([file, args, options]);
        return { stdout: "1.0" };
      },
    });

    await probes.binary("ffmpeg", ["--version"], { shell: false });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("ffmpeg");
    expect(calls[0]?.[1]).toEqual(["--version"]);
    expect(calls[0]?.[2]).toMatchObject({ shell: false, signal: expect.any(AbortSignal) });
  });

  it("uses an authenticated read-only request for the default model probe without reporting the key", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const systemProbes = createSystemDoctorProbes({
      async fetch(input, init) {
        calls.push([String(input), init]);
        return Response.json({ data: [{ id: "whisper-1" }, { id: "gpt-4.1-mini" }, { id: "gpt-4.1" }] });
      },
    });
    const probes: DoctorProbes = {
      ...systemProbes,
      async binary() { return { ok: true }; },
      async api() { return { ok: true }; },
      async feishuAppBot() { return { ok: true, verified: true }; },
      async vault() { return { ok: true }; },
    };
    const config: DoctorConfig = {
      ...configWithSecret("x-secret"),
      secrets: { aiApiKey: "model-secret" },
    };

    const report = await runDoctor(config, probes);

    expect(calls[0]?.[0]).toBe("https://api.openai.com/v1/models");
    expect(calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { Authorization: "Bearer model-secret" },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.stringify(report)).not.toContain("model-secret");
    expect(report.find((entry) => entry.capability === "model:transcription")).toMatchObject({
      ok: true,
      verified: false,
      status: "warning",
    });
  });

  it("fails a model capability when the selected model ID is absent", async () => {
    const probes = createSystemDoctorProbes({
      async fetch() {
        return Response.json({ data: [{ id: "different-model" }] });
      },
    });

    await expect(probes.model({ provider: "openai", model: "wanted-model" }, "summary"))
      .resolves.toMatchObject({ ok: false, verified: false });
  });

  it("uses a separate API key for each model capability", async () => {
    const calls: Array<{ url: string; authorization?: string }> = [];
    const system = createSystemDoctorProbes({
      async fetch(input, init) {
        calls.push({
          url: String(input),
          authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
        });
        return Response.json({ data: [{ id: "transcribe" }, { id: "vision" }, { id: "summary" }] });
      },
    });
    const probes: DoctorProbes = {
      ...system,
      async binary() { return { ok: true, verified: true }; },
      async api() { return { ok: true, verified: true }; },
      async feishuAppBot() { return { ok: true, verified: true }; },
      async vault() { return { ok: true, verified: true }; },
    };
    const config: DoctorConfig = {
      models: {
        transcription: { provider: "openai-compatible", baseUrl: "https://transcribe.test/v1", model: "transcribe" },
        vision: { provider: "openai-compatible", baseUrl: "https://vision.test/v1", model: "vision" },
        summary: { provider: "openai-compatible", baseUrl: "https://summary.test/v1", model: "summary" },
      },
      secrets: {
        transcriptionApiKey: "transcription-key",
        visionApiKey: "vision-key",
        summaryApiKey: "summary-key",
      },
    };

    await runDoctor(config, probes);

    expect(calls).toEqual([
      { url: "https://transcribe.test/v1/models", authorization: "Bearer transcription-key" },
      { url: "https://vision.test/v1/models", authorization: "Bearer vision-key" },
      { url: "https://summary.test/v1/models", authorization: "Bearer summary-key" },
    ]);
  });

  it("exchanges Feishu app credentials for a tenant token before reading bot info", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const probes = createSystemDoctorProbes({
      async fetch(input, init) {
        calls.push([String(input), init]);
        if (calls.length === 1) return Response.json({ code: 0, tenant_access_token: "temporary-token" });
        return Response.json({ code: 0, bot: { app_name: "test" } });
      },
    });

    await expect(probes.feishuAppBot("app-id", "app-secret")).resolves.toMatchObject({ ok: true });
    expect(calls[0]?.[0]).toContain("tenant_access_token/internal");
    expect(calls[0]?.[1]).toMatchObject({ method: "POST", body: JSON.stringify({ app_id: "app-id", app_secret: "app-secret" }) });
    expect(calls[1]?.[0]).toContain("/bot/v3/info/");
    expect(calls[1]?.[1]).toMatchObject({ method: "GET", headers: { Authorization: "Bearer temporary-token" } });
  });

  it("rejects Feishu HTTP 200 responses with business errors or invalid bot data", async () => {
    const businessError = createSystemDoctorProbes({
      async fetch() { return Response.json({ code: 999, tenant_access_token: "must-ignore" }); },
    });
    await expect(businessError.feishuAppBot("app", "secret")).resolves.toMatchObject({ ok: false });

    let call = 0;
    const invalidBot = createSystemDoctorProbes({
      async fetch() {
        call++;
        return call === 1
          ? Response.json({ code: 0, tenant_access_token: "temporary" })
          : Response.json({ code: 0, bot: {} });
      },
    });
    await expect(invalidBot.feishuAppBot("app", "secret")).resolves.toMatchObject({ ok: false });
  });

  it("rejects a Baidu HTTP 200 business error envelope", async () => {
    const token = "baidu-query-secret";
    let requested = "";
    const probes = createSystemDoctorProbes({
      async fetch(input) {
        requested = String(input);
        throw new Error(`request failed: ${requested}`);
      },
    });
    const config: DoctorConfig = {
      models: {
        transcription: { model: "a" }, vision: { model: "b" }, summary: { model: "c" },
      },
      connectors: { baidu: { enabled: true } },
      secrets: { baiduAccessToken: token },
    };
    const fake = fakeProbes();
    fake.api = probes.api;
    const report = await runDoctor(config, fake);

    expect(new URL(requested).searchParams.get("access_token")).toBe(token);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(formatDoctorReport(report)).not.toContain(token);
    await expect(probes.api({ service: "baidu", url: "https://openapi.baidu.com/read?access_token=other", method: "GET" }))
      .resolves.toMatchObject({ ok: false });
  });

  it("applies independent timeouts to execFile and fetch", async () => {
    const probes = createSystemDoctorProbes({
      timeoutMs: 5,
      async execFile(_file, _args, options) {
        await new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
        return {};
      },
      async fetch(_input, init) {
        await new Promise<void>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
        return new Response(null, { status: 200 });
      },
    });

    await expect(probes.binary("ffmpeg", ["--version"], { shell: false })).resolves.toMatchObject({ ok: false });
    await expect(probes.api({ service: "x", url: "https://api.x.com/2/users/me", method: "GET" })).resolves.toMatchObject({ ok: false });
  });

  it("creates and deletes only a canary inside the exact .mscs-health folder", async () => {
    const vault = mkdtempSync(path.join(tmpdir(), "mscs-vault-"));
    temporaryDirectories.push(vault);
    const probes = createSystemDoctorProbes();

    expect(await probes.vault(vault, ".mscs-health")).toMatchObject({ ok: true });
    expect(existsSync(path.join(vault, ".mscs-health"))).toBe(false);
  });

  it("preserves a pre-existing empty health folder while removing only its canary", async () => {
    const vault = mkdtempSync(path.join(tmpdir(), "mscs-vault-"));
    temporaryDirectories.push(vault);
    const health = path.join(vault, ".mscs-health");
    mkdirSync(health);

    expect(await createSystemDoctorProbes().vault(vault, ".mscs-health")).toMatchObject({ ok: true });
    expect(readdirSync(health)).toEqual([]);
  });

  it("rejects a health directory symlink or junction through a portable lstat simulation", async () => {
    const vault = mkdtempSync(path.join(tmpdir(), "mscs-vault-"));
    temporaryDirectories.push(vault);
    const probes = createSystemDoctorProbes({
      fs: {
        async lstat() {
          return {
            isSymbolicLink: () => true,
            isDirectory: () => true,
          } as Awaited<ReturnType<typeof import("node:fs/promises").lstat>>;
        },
      },
    });

    expect(await probes.vault(vault, ".mscs-health")).toMatchObject({ ok: false });
  });

  it("marks the vault probe failed when canary cleanup fails", async () => {
    const vault = mkdtempSync(path.join(tmpdir(), "mscs-vault-"));
    temporaryDirectories.push(vault);
    const probes = createSystemDoctorProbes({
      fs: {
        async unlink() { throw new Error("cleanup failed"); },
      },
    });

    expect(await probes.vault(vault, ".mscs-health")).toMatchObject({ ok: false });
  });

  it("times out a single hanging probe while retaining the rest of the matrix", async () => {
    const probes = fakeProbes();
    probes.model = async (_selection, capability, _authentication, signal) => {
      if (capability !== "vision") return { ok: true, verified: true };
      await new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      return { ok: true };
    };

    const base = configWithSecret("safe"); const config: DoctorConfig = { ...base, secrets: { ...base.secrets, aiApiKey: "model-key" } };
    const report = await runDoctor(config, probes, { timeoutMs: 5 });

    expect(report.find((entry) => entry.capability === "model:vision")?.ok).toBe(false);
    expect(report.find((entry) => entry.capability === "model:summary")?.ok).toBe(true);
  });
});

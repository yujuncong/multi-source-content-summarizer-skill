import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
    secrets: { xBearerToken: secret },
  };
}

function fakeProbes(): DoctorProbes {
  return {
    async binary(binary, args, options) {
      return { ok: binary !== "yt-dlp", message: `${binary}:${args.join(" ")}:${String(options.shell)}` };
    },
    async model(_selection, capability) {
      return { ok: capability !== "vision", message: "probe detail" };
    },
    async api(request) {
      return { ok: request.service === "x", message: "sk-visible" };
    },
    async vault() {
      return { ok: true };
    },
  };
}

describe("runDoctor", () => {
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

    expect(calls).toEqual([["ffmpeg", ["--version"], { shell: false }]]);
  });

  it("uses an authenticated read-only request for the default model probe without reporting the key", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const systemProbes = createSystemDoctorProbes({
      async fetch(input, init) {
        calls.push([String(input), init]);
        return new Response(null, { status: 200 });
      },
    });
    const probes: DoctorProbes = {
      ...systemProbes,
      async binary() { return { ok: true }; },
      async api() { return { ok: true }; },
      async vault() { return { ok: true }; },
    };
    const config: DoctorConfig = {
      ...configWithSecret("x-secret"),
      secrets: { aiApiKey: "model-secret" },
    };

    const report = await runDoctor(config, probes);

    expect(calls[0]).toEqual([
      "https://api.openai.com/v1/models",
      { method: "GET", headers: { Authorization: "Bearer model-secret" } },
    ]);
    expect(JSON.stringify(report)).not.toContain("model-secret");
  });

  it("creates and deletes only a canary inside the exact .mscs-health folder", async () => {
    const vault = mkdtempSync(path.join(tmpdir(), "mscs-vault-"));
    temporaryDirectories.push(vault);
    const probes = createSystemDoctorProbes();

    expect(await probes.vault(vault, ".mscs-health")).toEqual({ ok: true });
    expect(() => readFileSync(path.join(vault, ".mscs-health", "canary"))).toThrow();
    expect(() => readFileSync(path.join(vault, ".mscs-health"))).toThrow();
  });
});

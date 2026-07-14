import { describe, expect, it } from "vitest";
import { runSetup, type SetupProbes } from "../../src/cli/setup.js";
import { ScriptedPromptIo } from "../../src/cli/prompts.js";

function fakeProbes(): SetupProbes & { modalityChecks: string[] } {
  const modalityChecks: string[] = [];
  return {
    modalityChecks,
    async discoverModels(_provider, _baseUrl, capability) {
      return [`discovered-${capability}`];
    },
    async probeModel(selection, capability) {
      modalityChecks.push(`${capability}:${selection.model}`);
      return { ok: true };
    },
  };
}

describe("runSetup", () => {
  it("does not request credentials for disabled connectors", async () => {
    const io = new ScriptedPromptIo([
      "openai", "yes", "transcribe-model",
      "openai-compatible", "https://vision.example.test/v1", "yes", "manual-vision",
      "openai", "yes", "summary-model",
      "no", "no", "no", "no", "no",
    ]);

    await runSetup(io, fakeProbes());

    expect(io.questions.join("\n")).not.toMatch(/Baidu.*(secret|token)|X bearer|Bilibili.*cookie|Feishu.*secret/i);
  });

  it("selects, discovers, manually overrides, and probes all three model modalities", async () => {
    const io = new ScriptedPromptIo([
      "openai", "yes", "discovered-transcription",
      "openai-compatible", "https://vision.example.test/v1", "yes", "manual-vision",
      "openai", "yes", "discovered-summary",
      "no", "no", "no", "no", "no",
    ]);
    const probes = fakeProbes();

    const result = await runSetup(io, probes);

    expect(result.models).toEqual({
      transcription: { provider: "openai", model: "discovered-transcription" },
      vision: {
        provider: "openai-compatible",
        baseUrl: "https://vision.example.test/v1",
        model: "manual-vision",
      },
      summary: { provider: "openai", model: "discovered-summary" },
    });
    expect(probes.modalityChecks).toEqual([
      "transcription:discovered-transcription",
      "vision:manual-vision",
      "summary:discovered-summary",
    ]);
  });

  it("asks for connector credentials only after the connector is enabled", async () => {
    const io = new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "yes", "baidu-client", "baidu-secret", "https://localhost/callback",
      "yes", "x-read-token",
      "yes", "bili-cookie",
      "yes", "C:/notes/vault",
      "yes", "feishu-app", "feishu-secret",
    ]);

    const result = await runSetup(io, fakeProbes());

    expect(io.questions.join("\n")).toMatch(/Baidu client secret.*environment/i);
    expect(io.questions.join("\n")).toMatch(/X bearer token.*environment/i);
    expect(result.connectors.x).toEqual({ enabled: true, authMode: "bearer" });
    expect(JSON.stringify(result)).not.toMatch(/baidu-secret|x-read-token|bili-cookie|feishu-secret/);
  });
});

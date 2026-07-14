import { describe, expect, it } from "vitest";
import { runSetup, type SetupProbes } from "../../src/cli/setup.js";
import { ScriptedPromptIo, withAbortTimeout } from "../../src/cli/prompts.js";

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

    io.assertExhausted();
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

    io.assertExhausted();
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
      "yes", "baidu-access-token",
      "yes", "x-read-token",
      "yes", "bili-cookie",
      "yes", "C:/notes/vault",
      "yes", "feishu-app", "feishu-secret",
    ]);

    const result = await runSetup(io, fakeProbes());

    io.assertExhausted();
    expect(io.questions.join("\n")).toMatch(/Baidu OAuth access token.*environment/i);
    expect(io.questions.join("\n")).toMatch(/X OAuth 2\.0 PKCE user access token.*environment/i);
    expect(result.connectors.x).toEqual({ enabled: true, authMode: "oauth2-pkce-user" });
    expect(result.connectors.baidu).toEqual({ enabled: true, authMode: "oauth2-access-token" });
    expect(result.secrets.baiduAccessToken).toBe("baidu-access-token");
    expect(JSON.stringify(result)).not.toMatch(/baidu-access-token|x-read-token|bili-cookie|feishu-secret/);
  });

  it("rejects base URLs containing credentials, query parameters, or fragments", async () => {
    for (const invalid of [
      "https://user:pass@example.test/v1",
      "https://example.test/v1?key=value",
      "https://example.test/v1#fragment",
    ]) {
      const io = new ScriptedPromptIo(["openai-compatible", invalid]);
      await expect(runSetup(io, fakeProbes())).rejects.toThrow(/base URL/i);
    }
  });

  it("filters unsafe discovered IDs, removes duplicates, caps the list, and displays at most 20", async () => {
    const probes = fakeProbes();
    probes.discoverModels = async () => [
      "safe-model", "safe-model", "bad\u0000model", "x".repeat(129),
      ...Array.from({ length: 120 }, (_, index) => `model-${index}`),
    ];
    const io = new ScriptedPromptIo([
      "openai", "yes", "safe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "no", "no", "no", "no", "no",
    ]);

    await runSetup(io, probes);

    io.assertExhausted();
    const question = io.questions.find((item) => item.includes("discovered:"))!;
    expect(question).not.toContain("bad");
    expect(question).not.toContain("model-99");
    expect((question.match(/safe-model/g) ?? []).length).toBe(1);
    expect(question.length).toBeLessThan(700);
  });

  it("passes an AbortSignal to every ask and reports unused scripted answers", async () => {
    const io = new ScriptedPromptIo(["unused"]);
    const controller = new AbortController();
    controller.abort();

    await expect(io.ask("cancelled", controller.signal)).rejects.toThrow(/abort/i);
    expect(io.remainingAnswers).toBe(1);
    expect(() => io.assertExhausted()).toThrow(/1 unused/i);
  });

  it("rejects on timeout even when an operation ignores its AbortSignal", async () => {
    await expect(withAbortTimeout(() => new Promise<string>(() => undefined), { timeoutMs: 5 }))
      .rejects.toThrow(/timed out/i);
  }, 100);
});

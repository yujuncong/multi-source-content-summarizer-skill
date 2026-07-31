import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { runSetup, type SetupProbes } from "../../src/cli/setup.js";
import { ReadlinePromptIo, ScriptedPromptIo, withAbortTimeout } from "../../src/cli/prompts.js";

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
      "yes", "shared-ai", "no", "no", "no", "no", "no",
    ]);

    await runSetup(io, fakeProbes());

    io.assertExhausted();
    expect(io.questions.join("\n")).not.toMatch(/Baidu.*(secret|token)|X bearer|Bilibili.*cookie|Feishu.*secret/i);
  });

  it("uses the safe processing profile and explains blocked external providers", async () => {
    const io = new ScriptedPromptIo([
      "openai", "no", "t", "openai", "no", "v", "openai", "no", "s",
      "yes", "shared-ai", "no", "no", "no", "no", "no",
    ]);

    const result = await runSetup(io, fakeProbes());

    io.assertExhausted();
    expect(result.processing).toEqual({
      documents: { provider: "builtin", complexLayoutFallback: "disabled", imageOcr: "optional" },
      transcription: { wordTimestamps: "optional", diarization: "disabled" },
    });
    expect(io.notices.join("\n")).toMatch(/Docling.*WhisperX.*security policy/i);
    expect(io.questions.join("\n")).not.toMatch(/install.*(?:Docling|WhisperX)/i);
  });

  it("selects, discovers, manually overrides, and probes all three model modalities", async () => {
    const io = new ScriptedPromptIo([
      "openai", "yes", "discovered-transcription",
      "openai-compatible", "https://vision.example.test/v1", "yes", "manual-vision",
      "openai", "yes", "discovered-summary",
      "yes", "shared-ai", "no", "no", "no", "no", "no",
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

  it("securely collects independent AI capability keys and enables public Bilibili without cookies", async () => {
    const io = new ScriptedPromptIo([
      "openai", "no", "t", "openai", "no", "v", "openai", "no", "s",
      "no", "transcription-secret", "vision-secret", "summary-secret",
      "no", "no", "yes", "no", "no",
    ]);
    const result = await runSetup(io, fakeProbes()); io.assertExhausted();
    expect(result.connectors.bilibili).toEqual({ enabled: true });
    expect(result.secrets).toMatchObject({ transcriptionApiKey: "transcription-secret", visionApiKey: "vision-secret", summaryApiKey: "summary-secret" });
    expect(io.questions.join("\n")).not.toMatch(/Bilibili.*cookie|authenticated mode/i);
    expect(JSON.stringify(result)).not.toMatch(/transcription-secret|vision-secret|summary-secret/);
  });

  it("supports an explicit shared AI key choice", async () => {
    const io = new ScriptedPromptIo(["openai", "no", "t", "openai", "no", "v", "openai", "no", "s", "yes", "shared-secret", "no", "no", "no", "no", "no"]);
    const result = await runSetup(io, fakeProbes()); io.assertExhausted();
    expect(result.secrets.aiApiKey).toBe("shared-secret");
    expect(result.secrets.transcriptionApiKey).toBeUndefined();
  });

  it("asks for connector credentials only after the connector is enabled", async () => {
    const io = new ScriptedPromptIo([
      "openai", "no", "transcribe-model",
      "openai", "no", "vision-model",
      "openai", "no", "summary-model",
      "yes", "shared-ai",
      "yes", "baidu-access-token",
      "yes", "x-read-token",
      "yes",
      "yes", "C:/notes/vault",
      "yes", "app-bot", "feishu-app", "feishu-secret", "chat_id", "oc_chat",
    ]);

    const result = await runSetup(io, fakeProbes());

    io.assertExhausted();
    expect(io.questions.join("\n")).toMatch(/Baidu OAuth access token.*environment/i);
    expect(io.questions.join("\n")).toMatch(/X OAuth 2\.0 PKCE user access token.*environment/i);
    expect(result.connectors.x).toEqual({ enabled: true, authMode: "oauth2-pkce-user" });
    expect(result.connectors.baidu).toEqual({ enabled: true, authMode: "oauth2-access-token" });
    expect(result.connectors.feishu).toEqual({ enabled: true, authMode: "app-bot", appId: "feishu-app", targetType: "chat_id", targetId: "oc_chat", schedule: "0 10 * * *", timezone: "Asia/Shanghai" });
    expect(result.secrets.baiduAccessToken).toBe("baidu-access-token");
    expect(JSON.stringify(result)).not.toMatch(/shared-ai|baidu-access-token|x-read-token|feishu-secret/);
  });

  it("configures verified lark-cli user mode without requesting app credentials", async () => {
    const io = new ScriptedPromptIo(["openai", "no", "t", "openai", "no", "v", "openai", "no", "s", "yes", "shared-ai", "no", "no", "no", "no", "yes", "lark-cli-user", "verified", "open_id", "ou_a"]); const result = await runSetup(io, fakeProbes()); io.assertExhausted();
    expect(result.connectors.feishu).toMatchObject({ enabled: true, authMode: "lark-cli-user", targetType: "open_id", targetId: "ou_a" }); expect(result.secrets.feishuAppSecret).toBeUndefined(); expect(io.questions.join("\n")).toMatch(/auth status --verify.*im:message\.send_as_user/i);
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
      "yes", "shared-ai", "no", "no", "no", "no", "no",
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

  it.each([true, false])("does not echo secret input in TTY=%s mode", async (isTty) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk) => { rendered += chunk.toString(); });
    const io = new ReadlinePromptIo(input, output, {
      isTty,
      createInterface({ output: readlineOutput }) {
        return {
          async question() {
            readlineOutput.write("hidden-value");
            return "hidden-value";
          },
          close() {},
        };
      },
    });

    const value = await io.askSecret("Secret credential", new AbortController().signal);

    expect(value).toBe("hidden-value");
    expect(rendered).toContain("Secret credential");
    expect(rendered).not.toContain("hidden-value");
    io.close();
  });

  it("explicitly enables readline terminal mode for real TTY secret input", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let terminal: boolean | undefined;
    const io = new ReadlinePromptIo(input, output, {
      isTty: true,
      createInterface(options) {
        terminal = options.terminal;
        return { async question() { return "hidden"; }, close() {} };
      },
    });

    await io.askSecret("Secret", new AbortController().signal);

    expect(terminal).toBe(true);
    io.close();
  });

  it("aborts hidden secret input", async () => {
    const controller = new AbortController();
    const io = new ReadlinePromptIo(new PassThrough(), new PassThrough(), {
      isTty: true,
      createInterface() {
        return {
          question(_query, options) {
            return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
          },
          close() {},
        };
      },
    });
    const pending = io.askSecret("Secret credential", controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow(/cancelled/i);
  });
});

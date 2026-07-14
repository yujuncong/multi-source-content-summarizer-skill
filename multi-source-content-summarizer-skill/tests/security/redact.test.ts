import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/security/redact.js";

describe("redactSecrets", () => {
  it("redacts nested secret values", () => {
    expect(redactSecrets({ authorization: "Bearer abc", apiKey: "sk-test", title: "ok" })).toEqual({
      authorization: "[REDACTED]",
      apiKey: "[REDACTED]",
      title: "ok",
    });
  });

  it("recursively redacts secrets inside arrays without mutating the input", () => {
    const input = {
      entries: [{ password: "hunter2", metadata: { access_token: "token", label: "safe" } }],
    };

    expect(redactSecrets(input)).toEqual({
      entries: [
        { password: "[REDACTED]", metadata: { access_token: "[REDACTED]", label: "safe" } },
      ],
    });
    expect(input.entries[0]?.password).toBe("hunter2");
  });

  it("preserves untrusted source content even when its value resembles a secret", () => {
    expect(redactSecrets({ sourceContent: "sk-not-a-config-secret", text: "Bearer quoted text" })).toEqual({
      sourceContent: "sk-not-a-config-secret",
      text: "Bearer quoted text",
    });
  });

  it("redacts project environment and namespaced secret keys", () => {
    expect(
      redactSecrets({
        openaiApiKey: "one",
        AI_API_KEY: "two",
        FEISHU_APP_SECRET: "three",
        providerAccessToken: "four",
        databasePassword: "five",
        sourceContent: "keep",
      }),
    ).toEqual({
      openaiApiKey: "[REDACTED]",
      AI_API_KEY: "[REDACTED]",
      FEISHU_APP_SECRET: "[REDACTED]",
      providerAccessToken: "[REDACTED]",
      databasePassword: "[REDACTED]",
      sourceContent: "keep",
    });
  });

  it("does not allow __proto__ input to alter the returned object prototype", () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as Record<string, unknown>;

    const result = redactSecrets(input);

    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(result.safe).toBe("ok");
    expect((Object.prototype as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("preserves non-plain objects instead of converting them to empty records", () => {
    const createdAt = new Date("2026-07-15T00:00:00Z");
    const error = new Error("source failure");
    const map = new Map([["apiKey", "source data"]]);
    const set = new Set(["source data"]);

    const result = redactSecrets({ createdAt, error, map, set });

    expect(result.createdAt).toBe(createdAt);
    expect(result.error).toBe(error);
    expect(result.map).toBe(map);
    expect(result.set).toBe(set);
  });
});

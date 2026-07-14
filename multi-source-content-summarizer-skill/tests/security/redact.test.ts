import { describe, expect, it } from "vitest";
import { AppError } from "../../src/domain/errors.js";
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

  it("uses safe representations for Date, Map, Set, and custom instances", () => {
    const createdAt = new Date("2026-07-15T00:00:00Z");
    Object.defineProperty(createdAt, "AI_API_KEY", { value: "date-secret", enumerable: false });
    const map = new Map([["apiKey", "source data"]]);
    const set = new Set(["source data"]);
    class CustomValue {
      readonly aiApiKey = "custom-secret";
    }
    const custom = new CustomValue();

    const result = redactSecrets({ createdAt, map, set, custom });

    expect(result.createdAt).toBe("2026-07-15T00:00:00.000Z");
    expect(result.map).toEqual({ type: "Map" });
    expect(result.set).toEqual({ type: "Set" });
    expect(result.custom).toEqual({ type: "UnsupportedObject" });
    expect(JSON.stringify(result)).not.toMatch(/date-secret|custom-secret/);
    expect(custom.aiApiKey).toBe("custom-secret");
  });

  it("sanitizes Error and AppError without cause, stack, or secret own fields", () => {
    const cause = new Error("cause-secret");
    const error = new Error("unsafe-secret-message", { cause });
    Object.defineProperty(error, "AI_API_KEY", { value: "error-secret", enumerable: false });
    const appError = new AppError({
      code: "SOURCE_FAILED",
      retryable: false,
      publicMessage: "Safe public message",
      cause,
    });
    Object.defineProperty(appError, "aiApiKey", { value: "app-error-secret", enumerable: true });

    const result = redactSecrets({ error, appError });
    const serialized = JSON.stringify(result);

    expect(Object.getPrototypeOf(result.error)).toBeNull();
    expect(result.error).toMatchObject({ name: "Error", message: "[ERROR]", AI_API_KEY: "[REDACTED]" });
    expect(result.appError).toMatchObject({
      name: "AppError",
      message: "[ERROR]",
      code: "SOURCE_FAILED",
      retryable: false,
      publicMessage: "Safe public message",
      aiApiKey: "[REDACTED]",
    });
    expect(result.error).not.toHaveProperty("cause");
    expect(result.error).not.toHaveProperty("stack");
    expect(result.appError).not.toHaveProperty("cause");
    expect(serialized).not.toMatch(/cause-secret|unsafe-secret-message|error-secret|app-error-secret/);
    expect(error.cause).toBe(cause);
    expect(appError.cause).toBe(cause);
  });
});

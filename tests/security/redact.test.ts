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
});

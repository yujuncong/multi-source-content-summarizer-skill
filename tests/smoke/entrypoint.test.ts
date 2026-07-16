import { describe, expect, it } from "vitest";
import { buildInfo } from "../../src/index.js";
import { readFileSync } from "node:fs";

describe("entrypoint", () => {
  it("exposes stable build identity", () => {
    expect(buildInfo()).toEqual({ name: "multi-source-content-summarizer", version: "0.1.0" });
  });

  it("declares and documents the pdfjs-compatible Node floor", () => {
    const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const setup = readFileSync(new URL("../../skills/multi-source-content-summarizer/references/setup.md", import.meta.url), "utf8");
    expect(packageJson.engines.node).toBe(">=22.13.0");
    expect(`${readme}\n${setup}`).not.toMatch(/Node\.js 22 or newer/i);
    expect(readme).toContain("Node.js 22.13.0 or newer");
    expect(setup).toContain("Node.js 22.13.0 or newer");
  });

  it("documents only shipped Bilibili/X/document and AI-key capabilities", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8"); const setup = readFileSync(new URL("../../skills/multi-source-content-summarizer/references/setup.md", import.meta.url), "utf8"); const env = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    expect(`${readme}\n${setup}`).toMatch(/public Bilibili/i); expect(`${readme}\n${setup}`).toMatch(/does not support authenticated Bilibili|authenticated Bilibili.*not supported/i); expect(`${readme}\n${setup}`).not.toMatch(/Setup may accept an existing session secret/i);
    expect(`${readme}\n${setup}`).toMatch(/X.*root author/i); expect(`${readme}\n${setup}`).toMatch(/metadata-only/i); expect(`${readme}\n${setup}`).toMatch(/PDF.*DOCX/i);
    expect(`${readme}\n${setup}`).toMatch(/shared.*AI.*key/i); expect(env).not.toContain("BILIBILI_COOKIE");
  });
});

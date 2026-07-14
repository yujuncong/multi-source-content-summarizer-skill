import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runCli, runMcpCli } from "../../src/cli-runtime.js";

function captureIo() {
  const output: string[] = [];
  const errors: string[] = [];

  return {
    output,
    errors,
    io: {
      writeOutput: (message: string) => output.push(message),
      writeError: (message: string) => errors.push(message),
    },
  };
}

describe("CLI entrypoints", () => {
  it("maps npm binaries to dedicated built entrypoints", () => {
    const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

    expect(packageJson.bin).toEqual({
      mscs: "./dist/cli.js",
      "mscs-mcp": "./dist/mcp-cli.js",
    });
  });

  it("dispatches a supported command with visible output", () => {
    const capture = captureIo();

    expect(runCli(["doctor"], capture.io)).toBe(0);
    expect(capture.output).toEqual(["doctor command scaffold is ready."]);
    expect(capture.errors).toEqual([]);
  });

  it("rejects an unknown command with a clear error and usage", () => {
    const capture = captureIo();

    expect(runCli(["unknown"], capture.io)).toBe(1);
    expect(capture.errors.join("\n")).toContain('Unknown command "unknown".');
    expect(capture.errors.join("\n")).toContain("Usage: mscs <command>");
  });

  it("fails clearly when the MCP transport is not implemented", () => {
    const capture = captureIo();

    expect(runMcpCli([], capture.io)).not.toBe(0);
    expect(capture.output).toEqual([]);
    expect(capture.errors.join("\n")).toContain("MCP transport is not implemented or configured.");
  });
});

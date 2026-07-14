import { describe, expect, it } from "vitest";
import { buildInfo } from "../../src/index.js";

describe("entrypoint", () => {
  it("exposes stable build identity", () => {
    expect(buildInfo()).toEqual({ name: "multi-source-content-summarizer", version: "0.1.0" });
  });
});

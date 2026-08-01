import { describe, expect, it } from "vitest";

import { assertCollectionTransition } from "../../src/collections/state-machine.js";

describe("collection state machine", () => {
  it("permits durable forward transitions", () => {
    expect(() => assertCollectionTransition("queued", "distilling")).not.toThrow();
    expect(() => assertCollectionTransition("distilling", "synthesizing")).not.toThrow();
    expect(() => assertCollectionTransition("synthesizing", "publishing")).not.toThrow();
    expect(() => assertCollectionTransition("publishing", "completed")).not.toThrow();
  });

  it("only permits resuming failed collections", () => {
    expect(() => assertCollectionTransition("failed", "distilling")).not.toThrow();
    expect(() => assertCollectionTransition("completed", "queued")).toThrow(
      "Invalid collection state transition",
    );
    expect(() => assertCollectionTransition("cancelled", "distilling")).toThrow(
      "Invalid collection state transition",
    );
  });
});

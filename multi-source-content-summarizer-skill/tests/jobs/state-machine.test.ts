import { describe, expect, it } from "vitest";

import { assertTransition } from "../../src/jobs/state-machine.js";

describe("job state machine", () => {
  it("rejects publishing directly from queued", () => {
    expect(() => assertTransition("queued", "publishing")).toThrow(/invalid transition/i);
  });

  it("permits only adjacent processing stages", () => {
    expect(() => assertTransition("queued", "acquiring")).not.toThrow();
    expect(() => assertTransition("acquiring", "transcribing")).not.toThrow();
    expect(() => assertTransition("transcribing", "analyzing")).not.toThrow();
    expect(() => assertTransition("analyzing", "summarizing")).not.toThrow();
    expect(() => assertTransition("summarizing", "publishing")).not.toThrow();
    expect(() => assertTransition("publishing", "completed")).not.toThrow();
    expect(() => assertTransition("acquiring", "summarizing")).toThrow(/invalid transition/i);
  });

  it("allows active jobs to fail or be cancelled", () => {
    expect(() => assertTransition("analyzing", "failed")).not.toThrow();
    expect(() => assertTransition("queued", "cancelled")).not.toThrow();
    expect(() => assertTransition("completed", "failed")).toThrow(/invalid transition/i);
  });

  it("retries a failed job only at its saved checkpoint", () => {
    expect(() => assertTransition("failed", "analyzing", "analyzing")).not.toThrow();
    expect(() => assertTransition("failed", "summarizing", "analyzing")).toThrow(/invalid transition/i);
  });
});

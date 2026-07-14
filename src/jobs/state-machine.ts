import type { JobState } from "../domain/contracts.js";

const NEXT_STATE: Partial<Record<JobState, JobState>> = {
  queued: "acquiring",
  acquiring: "transcribing",
  transcribing: "analyzing",
  analyzing: "summarizing",
  summarizing: "publishing",
  publishing: "completed",
};

const ACTIVE_STATES = new Set<JobState>(Object.keys(NEXT_STATE) as JobState[]);

export function assertTransition(from: JobState, to: JobState, checkpoint?: JobState): void {
  const isNext = NEXT_STATE[from] === to;
  const isTerminalExit = ACTIVE_STATES.has(from) && (to === "failed" || to === "cancelled");
  const isRetry = from === "failed" && checkpoint === to && ACTIVE_STATES.has(to);

  if (!isNext && !isTerminalExit && !isRetry) {
    throw new Error(`Invalid transition from ${from} to ${to}`);
  }
}

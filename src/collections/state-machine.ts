import type { CollectionState } from "../domain/contracts.js";

export const collectionTransitions: Readonly<Record<CollectionState, readonly CollectionState[]>> = {
  queued: ["distilling", "cancelled"],
  distilling: ["synthesizing", "failed", "cancelled"],
  synthesizing: ["publishing", "failed", "cancelled"],
  publishing: ["completed", "failed", "cancelled"],
  completed: [],
  failed: ["distilling", "cancelled"],
  cancelled: [],
};

export function assertCollectionTransition(from: CollectionState, to: CollectionState): void {
  if (!collectionTransitions[from].includes(to)) {
    throw new Error(`Invalid collection state transition: ${from} -> ${to}`);
  }
}

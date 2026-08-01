import type { DistilledClaim } from "../domain/contracts.js";

export interface SourcedClaim {
  sourceJobId: string;
  snapshotHash: string;
  claim: DistilledClaim;
}

export interface CandidateCluster {
  topic: string;
  claims: SourcedClaim[];
}

const tokenAliases: Readonly<Record<string, string>> = {
  batches: "batch",
  smaller: "small",
  processing: "process",
  process: "use",
};

export function normalizedTopic(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((token) => tokenAliases[token] ?? token)
    .join(" ");
}

function tokens(value: string): Set<string> {
  return new Set(normalizedTopic(value).split(" ").filter(Boolean));
}

function topicKey(claim: DistilledClaim): string {
  const topic = normalizedTopic(claim.topic);
  return topic || normalizedTopic(claim.statement).split(" ").slice(0, 8).join(" ");
}

function overlap(left: Set<string>, right: Set<string>): { common: number; jaccard: number } {
  let common = 0;
  for (const token of left) if (right.has(token)) common += 1;
  const total = new Set([...left, ...right]).size;
  return { common, jaccard: total === 0 ? 0 : common / total };
}

function sourceThenClaim(left: SourcedClaim, right: SourcedClaim): number {
  return left.sourceJobId.localeCompare(right.sourceJobId)
    || left.claim.id.localeCompare(right.claim.id)
    || left.snapshotHash.localeCompare(right.snapshotHash);
}

function clusterMatch(key: string, cluster: CandidateCluster): number | undefined {
  const candidate = tokens(key);
  const existing = tokens(cluster.topic);
  const comparison = overlap(candidate, existing);
  if (comparison.common < 3 || comparison.jaccard < 0.6) return undefined;
  return comparison.jaccard;
}

export function buildCandidateClusters(claims: readonly SourcedClaim[]): CandidateCluster[] {
  const clusters: CandidateCluster[] = [];
  const sorted = [...claims].sort((left, right) => topicKey(left.claim).localeCompare(topicKey(right.claim)) || sourceThenClaim(left, right));
  for (const item of sorted) {
    const key = topicKey(item.claim);
    const candidates = clusters
      .map((cluster, index) => ({ cluster, index, score: clusterMatch(key, cluster) }))
      .filter((candidate): candidate is { cluster: CandidateCluster; index: number; score: number } => candidate.score !== undefined)
      .sort((left, right) => right.score - left.score || left.cluster.topic.localeCompare(right.cluster.topic));
    const target = candidates[0]?.cluster;
    if (target) target.claims.push(item);
    else clusters.push({ topic: key, claims: [item] });
  }
  return clusters
    .map((cluster) => ({ ...cluster, claims: [...cluster.claims].sort(sourceThenClaim) }))
    .sort((left, right) => left.topic.localeCompare(right.topic));
}

import type { CollectionMember, CollectionSynthesis } from "../domain/contracts.js";

export interface CollectionTemplateInput {
  title: string;
  versionHash: string;
  tags: readonly string[];
  members: readonly CollectionMember[];
  synthesis: CollectionSynthesis;
  cardTargets: ReadonlyMap<string, string>;
  citation: (references: CollectionSynthesis["abstractEvidence"]) => string[];
  safe: (value: string) => string;
  collectionTarget: string;
}

function lines(values: readonly string[]): string {
  return values.length ? values.join("\n") : "- 无";
}

export function renderCollectionNote(input: CollectionTemplateInput): string {
  const coverage = input.members.map((member) => member.status === "ready"
    ? `| ${input.safe(member.jobId)} | ${input.safe(member.source.title)} | 已纳入 | ${input.safe(member.versionHash)} |`
    : `| ${input.safe(member.jobId)} | ${input.safe(member.source.title)} | 缺失（${input.safe(member.missingCode)}） | ${input.safe(member.versionHash)} |`);
  const agreements = input.synthesis.agreements.flatMap((agreement) => [
    `### ${input.safe(agreement.topic)}`,
    input.safe(agreement.statement),
    ...input.citation(agreement.evidence),
  ]);
  const conflicts = input.synthesis.conflicts.flatMap((conflict) => [
    `### ${input.safe(conflict.topic)}`,
    ...conflict.positions.flatMap((position) => [
      `- ${input.safe(position.sourceJobId)}：${input.safe(position.statement)}`,
      ...input.citation(position.evidence).map((line) => `  ${line}`),
    ]),
  ]);
  const sections = input.synthesis.sections.flatMap((section) => [
    `### ${input.safe(section.title)}`,
    input.safe(section.body),
    ...input.citation(section.evidence),
  ]);
  const notes = input.synthesis.processingNotes.map((note) => `- ${input.safe(note.code)}：${input.safe(note.message)}`);
  const cards = input.synthesis.cards.map((card) => `- [[${input.cardTargets.get(card.slug)!}|${input.safe(card.title)}]]`);
  return [
    "---",
    `title: ${JSON.stringify(input.title)}`,
    `version_hash: ${JSON.stringify(input.versionHash)}`,
    `tags: ${JSON.stringify([...input.tags])}`,
    "---",
    "",
    `# ${input.safe(input.title)}`,
    "",
    "## 来源覆盖",
    "",
    "| 作业 | 来源 | 状态 | 版本 |",
    "| --- | --- | --- | --- |",
    ...coverage,
    "",
    "## 摘要",
    "",
    input.safe(input.synthesis.abstract),
    ...input.citation(input.synthesis.abstractEvidence),
    "",
    "## 一致结论",
    "",
    lines(agreements),
    "",
    "## 存在分歧的观点",
    "",
    lines(conflicts),
    "",
    "## 主题结论",
    "",
    lines(sections),
    "",
    "## 主题知识卡片",
    "",
    lines(cards),
    "",
    "## 处理说明",
    "",
    lines(notes),
    "",
  ].join("\n");
}

export function renderCollectionCard(input: CollectionTemplateInput, card: CollectionSynthesis["cards"][number], links: readonly string[]): string {
  const knownLinks = links.map((slug) => input.cardTargets.get(slug)).filter((value): value is string => value !== undefined);
  return [
    "---",
    `title: ${JSON.stringify(card.title)}`,
    `provenance: ${JSON.stringify(card.provenance)}`,
    "---",
    "",
    `# ${input.safe(card.title)}`,
    "",
    input.safe(card.summary),
    "",
    input.safe(card.body),
    "",
    "## 证据",
    "",
    ...input.citation(card.evidence),
    "",
    "## 相关卡片",
    "",
    lines(knownLinks.map((target) => `- [[${target}]]`)),
    "",
    `来源：[[${input.collectionTarget}]]`,
    "",
  ].join("\n");
}

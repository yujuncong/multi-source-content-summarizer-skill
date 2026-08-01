import type { EvidenceReference, KnowledgeCard, SourceDescriptor, SummaryResult } from "../domain/contracts.js";

export interface RenderContext {
  source: SourceDescriptor;
  summary: SummaryResult;
  versionHash: string;
  sourceStem: string;
  attachmentBySource: ReadonlyMap<string, string>;
  cardTargetBySlug: ReadonlyMap<string, string>;
  transcriptReference?: string;
  project?: string;
  tags?: string[];
}

function yaml(value: string): string { return JSON.stringify(value).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d"); }
export function safeMarkdown(value: string): string {
  return value
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/([\\`*_[\]{}()#+\-.!|~=^$])/g, "\\$1");
}
export function timestamp(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) throw new TypeError("Evidence timestamp must be finite and non-negative");
  const seconds = Math.floor(value / 1_000); const hours = Math.floor(seconds / 3_600); const minutes = Math.floor((seconds % 3_600) / 60);
  return [hours, minutes, seconds % 60].map((part) => String(part).padStart(2, "0")).join(":");
}
function evidenceLocation(evidence: EvidenceReference): string[] {
  if (evidence.pageNumber !== undefined || evidence.blockId) {
    return [
      ...(evidence.pageNumber !== undefined ? [`第 ${evidence.pageNumber} 页`] : []),
      ...(evidence.blockId ? [safeMarkdown(evidence.blockId)] : []),
    ];
  }
  if (evidence.timestampMs !== undefined) {
    return [
      evidence.endTimestampMs === undefined
        ? timestamp(evidence.timestampMs)
        : `${timestamp(evidence.timestampMs)}–${timestamp(evidence.endTimestampMs)}`,
      ...(evidence.speaker ? [safeMarkdown(evidence.speaker)] : []),
    ];
  }
  return [];
}
function evidenceLine(evidence: EvidenceReference, sourceUrl: string, attachmentBySource: ReadonlyMap<string, string>): string {
  const parts = [
    ...(evidence.evidenceId ? [safeMarkdown(evidence.evidenceId)] : []),
    ...evidenceLocation(evidence),
    `来源: <${sourceUrl}>`,
  ];
  if (evidence.framePath) { const target = attachmentBySource.get(evidence.framePath); if (target) parts.push(`截图: ![[${target}]]`); }
  if (evidence.sourceQuote) parts.push(`引文: ${safeMarkdown(evidence.sourceQuote)}`);
  return `- ${parts.join(" · ")}`;
}
function evidenceLines(items: readonly EvidenceReference[], sourceUrl: string, attachments: ReadonlyMap<string, string>): string {
  return items.map((item) => evidenceLine(item, sourceUrl, attachments)).join("\n") || "- 无";
}

export function renderSourceNote(context: RenderContext): string {
  const url = context.source.canonicalUrl!;
  const sections = context.summary.sections.map((section) => `### ${safeMarkdown(section.title)}\n\n${safeMarkdown(section.body)}\n\n${evidenceLines(section.evidence, url, context.attachmentBySource)}`).join("\n\n");
  const screenshots = [...new Set([...context.attachmentBySource.values()])].map((target) => `- ![[${target}]] · 来源: <${url}>`).join("\n") || "- 无";
  const cards = context.summary.cards.map((card) => `- [[${context.cardTargetBySlug.get(card.slug)!}]]`).join("\n") || "- 无";
  const processingNotes = context.summary.processingNotes?.length
    ? `\n\n## 处理说明\n\n${context.summary.processingNotes.map((note) => `- ${safeMarkdown(note.code)}: ${safeMarkdown(note.message)}`).join("\n")}`
    : "";
  const tags = context.tags?.length ? `\ntags:\n${context.tags.map((tag) => `  - ${yaml(tag)}`).join("\n")}` : "\ntags: []";
  return `---\nplatform: ${yaml(context.source.kind)}\ncontent_id: ${yaml(context.source.contentId)}\nversion_hash: ${yaml(context.versionHash)}\ntitle: ${yaml(context.source.title)}\nsource_url: ${yaml(url)}\nproject: ${yaml(context.project ?? "Inbox")}${tags}\n---\n\n# ${safeMarkdown(context.source.title)}\n\n## 完整总结\n\n${safeMarkdown(context.summary.abstract)}\n\n${evidenceLines(context.summary.abstractEvidence, url, context.attachmentBySource)}\n\n## 章节\n\n${sections || "无"}\n\n## 关键截图\n\n${screenshots}${processingNotes}\n\n## 行动项\n\n- 待人工确认\n\n## 主题知识卡片\n\n${cards}\n\n## 转录引用\n\n${context.transcriptReference ? safeMarkdown(context.transcriptReference) : "未提供"}\n`;
}

export function renderCardNote(card: KnowledgeCard, context: RenderContext, linkedSlugs: ReadonlySet<string>): string {
  const url = context.source.canonicalUrl!;
  const relationships = [...linkedSlugs].sort().map((slug) => context.cardTargetBySlug.get(slug)!).filter(Boolean);
  const relationshipYaml = relationships.length ? `\n${relationships.map((target) => `  - ${yaml(target)}`).join("\n")}` : " []";
  const links = relationships.map((target) => `- [[${target}]]`).join("\n") || "- 无";
  return `---\ntitle: ${yaml(card.title)}\nsummary: ${yaml(card.summary)}\nsources:\n  - ${yaml(url)}\nprovenance: ${yaml(card.provenance)}\nlifecycle: "active"\nrelationships:${relationshipYaml}\nsource_note: ${yaml(`Sources/${context.sourceStem}`)}\n---\n\n# ${safeMarkdown(card.title)}\n\n${safeMarkdown(card.summary)}\n\n${safeMarkdown(card.body)}\n\n## 证据\n\n${evidenceLines(card.evidence, url, context.attachmentBySource)}\n\n## 关系\n\n${links}\n\n## 来源\n\n- [[Sources/${context.sourceStem}]] · <${url}>\n`;
}

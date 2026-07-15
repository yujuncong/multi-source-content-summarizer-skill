import type { KnowledgeCard } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";

export function safeCardSlug(value: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 100) {
    throw new AppError({ code: "OBSIDIAN_CONTENT_INVALID", retryable: false, publicMessage: "Knowledge card slug is unsafe" });
  }
  return value;
}

/** A declared link is semantic evidence; its reverse is the corresponding backlink. */
export function supportedBidirectionalLinks(cards: readonly KnowledgeCard[]): Map<string, Set<string>> {
  const slugs = new Set<string>();
  for (const card of cards) {
    const slug = safeCardSlug(card.slug);
    if (slugs.has(slug)) throw new AppError({ code: "OBSIDIAN_CONTENT_INVALID", retryable: false, publicMessage: "Knowledge card slugs must be unique" });
    slugs.add(slug);
  }
  const links = new Map([...slugs].map((slug) => [slug, new Set<string>()]));
  for (const card of cards) {
    for (const candidate of card.links) {
      if (candidate === card.slug || !slugs.has(candidate)) continue;
      links.get(card.slug)!.add(candidate);
      links.get(candidate)!.add(card.slug);
    }
  }
  return links;
}

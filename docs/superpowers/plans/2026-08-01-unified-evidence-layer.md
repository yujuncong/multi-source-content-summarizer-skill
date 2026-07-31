# Unified Evidence Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the first-phase unified evidence layer so documents cite pages and blocks, media cites aligned time ranges and optional words/speakers, summaries cite stable evidence IDs, and Obsidian preserves only verified cited evidence.

**Architecture:** Add a provider-neutral evidence model beside the existing domain contracts, then adapt current PDF/DOCX/OpenXML/OCR/transcription outputs into it. Preserve the existing job state machine and legacy summary/output fields during migration; the host resolves model-returned evidence IDs into trusted locators before publishing. No Docling or WhisperX package is installed in this phase.

**Tech Stack:** TypeScript 5.9, Node.js 22.13+, Vitest 4, Zod 4, `pdfjs-dist`, `mammoth`, `yauzl`, `jsdom`, `sharp`, existing OCR/FFmpeg/OpenAI-compatible providers, SQLite, Markdown/Obsidian.

## Global Constraints

- Work only in `multi-source-content-summarizer-skill/` plus this plan and the approved specification.
- Add no production or development dependency in this phase.
- Do not install or enable Docling or WhisperX; their full-repository scans were `100/100 · CRITICAL · DO_NOT_INSTALL` on 2026-07-31.
- Do not add Python, CUDA, a graph database, a resident model service, implicit model downloads, or network access to document parsing.
- Platform or user subtitles remain preferred over ASR.
- Page numbers are one-based; media time is a non-negative integer in milliseconds; document bounding boxes are normalized `[left, top, right, bottom]` values in `[0, 1]`.
- Absolute local paths and credentials must not enter model input, Obsidian content, Feishu content, or ordinary logs.
- Keep legacy `timestampMs`, `framePath`, and `sourceQuote` evidence fields readable during migration; new summaries must prefer `evidenceId`.
- Only evidence referenced by verified Obsidian output may retain an attachment; successful cleanup removes all other task-owned temporary files.
- Follow strict RED-GREEN-REFACTOR: every production behavior starts with a test that fails for the expected missing behavior.
- Each task ends in one focused commit; do not combine tasks or refactor unrelated files.

---

## File Map

### New files

- `multi-source-content-summarizer-skill/src/evidence/model.ts` — evidence types, locator validation, stable identity inputs.
- `multi-source-content-summarizer-skill/src/evidence/normalize.ts` — converts transcript, document, text, OCR, and frames into `EvidenceBundle`.
- `multi-source-content-summarizer-skill/src/sources/openxml.ts` — bounded PPTX/XLSX ZIP/XML structure extraction using existing dependencies.
- `multi-source-content-summarizer-skill/tests/evidence/normalize.test.ts` — stable IDs, locator rules, redaction boundaries, and deduplication.
- `multi-source-content-summarizer-skill/tests/sources/openxml.test.ts` — PPTX/XLSX structure and archive-safety coverage.

### Modified files

- `multi-source-content-summarizer-skill/src/domain/contracts.ts` — word timing, alignment metadata, document formats, evidence-aware provider contracts.
- `multi-source-content-summarizer-skill/src/sources/documents.ts` — structured PDF/DOCX extraction plus legacy text wrapper.
- `multi-source-content-summarizer-skill/src/sources/local/connector.ts` — authorized local document/image acquisition.
- `multi-source-content-summarizer-skill/src/sources/baidu/connector.ts` — structured document artifacts and added PPTX/XLSX/image formats.
- `multi-source-content-summarizer-skill/src/ai/transcription.ts` — optional word timestamps and chunk-offset alignment.
- `multi-source-content-summarizer-skill/src/ai/summary.ts` — evidence-ID schema, evidence chunking, trusted resolution, and validation.
- `multi-source-content-summarizer-skill/src/ai/prompts.ts` — instruct the model to cite supplied evidence IDs only.
- `multi-source-content-summarizer-skill/src/jobs/worker.ts` — checkpoint schemas for richer transcript/document/evidence references.
- `multi-source-content-summarizer-skill/src/runtime/default.ts` — build one `EvidenceBundle` and supply it to summary processing.
- `multi-source-content-summarizer-skill/src/outputs/templates.ts` — render page/block/time-range/speaker citations.
- `multi-source-content-summarizer-skill/src/outputs/obsidian.ts` — validate new evidence and retain only cited attachments.
- `multi-source-content-summarizer-skill/src/config/schema.ts` — built-in document and transcription-detail settings.
- `multi-source-content-summarizer-skill/src/cli/doctor.ts` — processing capability matrix without invoking blocked software.
- `multi-source-content-summarizer-skill/README.md` — supported evidence and safe degradation behavior.
- `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md` — configuration and capability guidance.
- Existing tests under `tests/ai`, `tests/config`, `tests/jobs`, `tests/outputs`, `tests/runtime`, `tests/sources`, and `tests/e2e` — migration and regression coverage.

---

### Task 1: Stable Evidence Domain Model

**Files:**
- Create: `multi-source-content-summarizer-skill/src/evidence/model.ts`
- Modify: `multi-source-content-summarizer-skill/src/domain/contracts.ts`
- Test: `multi-source-content-summarizer-skill/tests/evidence/normalize.test.ts`

**Interfaces:**
- Consumes: `SourceDescriptor`, UTF-8 evidence text, media/document/web/platform locators.
- Produces: `EvidenceItem`, `EvidenceBundle`, `EvidenceLocator`, `TranscriptWord`, `TranscriptAlignment`, `createEvidenceItem(input)`.

- [ ] **Step 1: Write failing evidence identity and locator tests**

```ts
import { describe, expect, it } from "vitest";
import { createEvidenceItem } from "../../src/evidence/model.js";

describe("unified evidence model", () => {
  it("creates the same ID for the same source version, content, and locator", () => {
    const input = {
      sourceId: "baidu:42@sha256:abc",
      kind: "document-paragraph" as const,
      text: "A cited fact",
      locator: { type: "document" as const, pageNumber: 2, blockId: "p2-b4" },
      provenance: "extracted" as const,
    };
    expect(createEvidenceItem(input).id).toBe(createEvidenceItem(input).id);
    expect(createEvidenceItem({ ...input, locator: { ...input.locator, pageNumber: 3 } }).id)
      .not.toBe(createEvidenceItem(input).id);
  });

  it("rejects zero-based pages, reversed time ranges, and invalid bounding boxes", () => {
    expect(() => createEvidenceItem({ sourceId: "s", kind: "document-paragraph", text: "x", locator: { type: "document", pageNumber: 0, blockId: "b" }, provenance: "extracted" })).toThrow(/page/i);
    expect(() => createEvidenceItem({ sourceId: "s", kind: "transcript-segment", text: "x", locator: { type: "media", startMs: 20, endMs: 10 }, provenance: "extracted" })).toThrow(/time/i);
    expect(() => createEvidenceItem({ sourceId: "s", kind: "document-image", locator: { type: "document", blockId: "i", bbox: [-1, 0, 1, 1] }, provenance: "extracted" })).toThrow(/bounding/i);
  });
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- tests/evidence/normalize.test.ts`

Expected: FAIL because `src/evidence/model.ts` does not exist.

- [ ] **Step 3: Implement the evidence types and stable hash constructor**

```ts
// src/domain/contracts.ts
export type EvidenceKind = "transcript-segment" | "transcript-word" | "subtitle" | "document-heading" | "document-paragraph" | "document-table" | "document-image" | "frame" | "ocr" | "platform-text" | "web-text";
export type EvidenceLocator =
  | { type: "media"; startMs: number; endMs?: number; speaker?: string; frameId?: string }
  | { type: "document"; pageNumber?: number; blockId: string; bbox?: readonly [number, number, number, number] }
  | { type: "web"; canonicalUrl: string; selector?: string; quoteHash: string }
  | { type: "platform"; contentId: string; itemId?: string };
export interface EvidenceItem { id: string; sourceId: string; kind: EvidenceKind; text?: string; locator: EvidenceLocator; confidence?: number; provenance: "platform" | "original" | "extracted" | "model-derived"; contentHash: string; retainedAssetPath?: string }
export interface EvidenceBundle { sourceId: string; items: EvidenceItem[]; degraded: Array<{ code: string; message: string }> }
export interface ProcessingNote { code: string; message: string; severity: "warning" }

// src/evidence/model.ts
import { createHash } from "node:crypto";
import type { EvidenceBundle, EvidenceItem, EvidenceKind, EvidenceLocator } from "../domain/contracts.js";
export type { EvidenceBundle, EvidenceItem, EvidenceKind, EvidenceLocator } from "../domain/contracts.js";

function validateLocator(locator: EvidenceLocator): void {
  if (locator.type === "media" && (!Number.isInteger(locator.startMs) || locator.startMs < 0 || (locator.endMs !== undefined && (!Number.isInteger(locator.endMs) || locator.endMs < locator.startMs)))) throw new TypeError("Evidence time range is invalid");
  if (locator.type === "document" && (locator.pageNumber !== undefined && (!Number.isInteger(locator.pageNumber) || locator.pageNumber < 1))) throw new TypeError("Evidence page is invalid");
  if (locator.type === "document" && locator.bbox && (locator.bbox.some((value) => !Number.isFinite(value) || value < 0 || value > 1) || locator.bbox[2] < locator.bbox[0] || locator.bbox[3] < locator.bbox[1])) throw new TypeError("Evidence bounding box is invalid");
}

export function createEvidenceItem(input: Omit<EvidenceItem, "id" | "contentHash">): EvidenceItem {
  validateLocator(input.locator);
  const text = input.text?.replace(/\s+/g, " ").trim();
  const contentHash = createHash("sha256").update(text ?? "").digest("hex");
  const identity = JSON.stringify({ sourceId: input.sourceId, kind: input.kind, locator: input.locator, contentHash });
  return { ...input, ...(text ? { text } : {}), contentHash, id: `ev_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}` };
}
```

Add `TranscriptWord`, `TranscriptAlignment`, optional `words`, `alignment`, `language`, and `confidence` to `TranscriptSegment`. Extend `EvidenceReference` with optional `evidenceId`, `endTimestampMs`, `speaker`, `pageNumber`, and `blockId` while retaining its three legacy fields. Add optional `processingNotes: ProcessingNote[]` to `SummaryResult`; these notes are host-authored capability degradation records, never model-authored facts.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `npm test -- tests/evidence/normalize.test.ts`

Expected: PASS.

- [ ] **Step 5: Run TypeScript build and domain regressions**

Run: `npm run build && npm test -- tests/jobs/state-machine.test.ts tests/outputs/obsidian.test.ts`

Expected: build succeeds and both existing suites pass.

- [ ] **Step 6: Commit the domain model**

```bash
git add multi-source-content-summarizer-skill/src/evidence/model.ts multi-source-content-summarizer-skill/src/domain/contracts.ts multi-source-content-summarizer-skill/tests/evidence/normalize.test.ts
git commit -m "feat: add stable unified evidence model"
```

---

### Task 2: Structured PDF and DOCX Extraction

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/domain/contracts.ts`
- Modify: `multi-source-content-summarizer-skill/src/sources/documents.ts`
- Modify: `multi-source-content-summarizer-skill/tests/sources/documents.test.ts`

**Interfaces:**
- Consumes: local regular file path, `"pdf" | "docx"`, `DocumentLimits`.
- Produces: `StructuredDocument`, `DocumentBlock`, `extractStructuredDocument(file, format, limits)`, compatible `extractDocumentText(...)`.

- [ ] **Step 1: Add failing structured extraction tests**

```ts
it("preserves PDF page and stable block locations", async () => {
  const result = await extractStructuredDocument(pdfFixture, "pdf", { maxPages: 5 });
  expect(result.blocks).toEqual(expect.arrayContaining([
    expect.objectContaining({ pageNumber: 1, blockId: "pdf-p1-b1", kind: "paragraph" }),
  ]));
  expect(result.text).toBe(result.blocks.map((block) => block.text).filter(Boolean).join("\n"));
});

it("preserves DOCX headings, lists, paragraphs, and tables", async () => {
  const result = await extractStructuredDocument(docxFixture, "docx");
  expect(result.blocks.map((block) => block.kind)).toEqual(expect.arrayContaining(["heading", "paragraph", "list", "table"]));
  expect(result.blocks.every((block) => /^docx-b\d+$/.test(block.blockId))).toBe(true);
});
```

- [ ] **Step 2: Run document tests and verify RED**

Run: `npm test -- tests/sources/documents.test.ts`

Expected: FAIL because `extractStructuredDocument` and structured block types are missing.

- [ ] **Step 3: Implement structured types and keep the legacy wrapper**

```ts
export type DocumentFormat = "pdf" | "docx" | "pptx" | "xlsx" | "image";
export type DocumentBlockKind = "heading" | "paragraph" | "list" | "table" | "image";
export interface DocumentBlock { blockId: string; kind: DocumentBlockKind; text?: string; pageNumber?: number; bbox?: [number, number, number, number] }
export interface StructuredDocument { format: DocumentFormat; text: string; blocks: DocumentBlock[]; degraded: Array<{ code: string; message: string }> }

export async function extractDocumentText(file: string, format: "pdf" | "docx", input: DocumentLimits = {}): Promise<string> {
  return (await extractStructuredDocument(file, format, input)).text;
}
```

Define `DocumentFormat`, `DocumentBlockKind`, `DocumentBlock`, and `StructuredDocument` in `domain/contracts.ts`; `documents.ts` imports them so connectors do not depend on a source implementation module. For PDF, emit blocks per page in extraction order, derive bounded normalized coordinates from text-item transforms and the page viewport, and record `DOCUMENT_STRUCTURE_DEGRADED` when a page has no readable text. For DOCX, call `mammoth.convertToHtml`, parse with `JSDOM`, and map `h1`-`h6`, `p`, `li`, `table`, and `img` nodes in document order. Reuse the current DOCX ZIP preflight and all byte, entry, page, and text limits.

- [ ] **Step 4: Run document tests and verify GREEN**

Run: `npm test -- tests/sources/documents.test.ts`

Expected: PASS, including existing encrypted, oversized, corrupt ZIP, and text compatibility tests.

- [ ] **Step 5: Commit structured PDF/DOCX parsing**

```bash
git add multi-source-content-summarizer-skill/src/domain/contracts.ts multi-source-content-summarizer-skill/src/sources/documents.ts multi-source-content-summarizer-skill/tests/sources/documents.test.ts
git commit -m "feat: preserve PDF and DOCX evidence structure"
```

---

### Task 3: Bounded PPTX, XLSX, and Image Artifacts

**Files:**
- Create: `multi-source-content-summarizer-skill/src/sources/openxml.ts`
- Create: `multi-source-content-summarizer-skill/tests/sources/openxml.test.ts`
- Modify: `multi-source-content-summarizer-skill/src/sources/documents.ts`
- Modify: `multi-source-content-summarizer-skill/src/sources/local/connector.ts`
- Modify: `multi-source-content-summarizer-skill/src/sources/baidu/connector.ts`
- Modify: `multi-source-content-summarizer-skill/tests/sources/local.test.ts`
- Modify: `multi-source-content-summarizer-skill/tests/sources/baidu.test.ts`

**Interfaces:**
- Consumes: bounded local PPTX/XLSX/image files already inside a job directory.
- Produces: structured document artifacts for `pdf`, `docx`, `pptx`, `xlsx`, and `image`; media remains unchanged.

- [ ] **Step 1: Write failing OpenXML and connector tests**

```ts
it("extracts slides in numeric order with one-based page numbers", async () => {
  const result = await extractOpenXmlDocument(pptxFixture, "pptx", limits);
  expect(result.blocks).toEqual([
    expect.objectContaining({ blockId: "pptx-p1-b1", pageNumber: 1, text: "First slide" }),
    expect.objectContaining({ blockId: "pptx-p2-b1", pageNumber: 2, text: "Second slide" }),
  ]);
});

it("rejects ZIP traversal and uncompressed-size overflow before XML parsing", async () => {
  await expect(extractOpenXmlDocument(traversalArchive, "xlsx", limits)).rejects.toMatchObject({ code: "DOCUMENT_INVALID" });
  await expect(extractOpenXmlDocument(zipBombFixture, "pptx", { ...limits, maxUncompressedBytes: 32 })).rejects.toMatchObject({ code: "DOCUMENT_TOO_LARGE" });
});

it.each([".pdf", ".docx", ".pptx", ".xlsx", ".png"])("acquires local %s as a document artifact", async (extension) => {
  const acquired = await connector.acquire({ source: fixture(extension), signal }, jobDir);
  expect(acquired.artifacts).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "document" })]));
});
```

- [ ] **Step 2: Run OpenXML and connector tests and verify RED**

Run: `npm test -- tests/sources/openxml.test.ts tests/sources/local.test.ts tests/sources/baidu.test.ts`

Expected: FAIL because PPTX/XLSX/image formats and `extractOpenXmlDocument` are not supported.

- [ ] **Step 3: Implement bounded ZIP/XML extraction**

```ts
export async function extractOpenXmlDocument(
  file: string,
  format: "pptx" | "xlsx",
  limits: Required<DocumentLimits>,
): Promise<StructuredDocument> {
  const entries = await readBoundedZipEntries(file, limits);
  return format === "pptx" ? parsePresentation(entries, limits) : parseWorkbook(entries, limits);
}
```

`readBoundedZipEntries` must reject encrypted entries, NULs, absolute paths, normalized `../` paths, excessive entry counts, excessive total uncompressed bytes, duplicate XML entry names, and XML bodies beyond the configured text budget. Parse XML with `new JSDOM(xml, { contentType: "text/xml" })`; use `localName` instead of trusting prefixes. PPTX blocks follow numeric slide order. XLSX blocks identify worksheet and cell range, resolve shared strings within bounds, and never evaluate formulas or macros.

- [ ] **Step 4: Extend document dispatch and source connectors**

```ts
export type AcquisitionArtifact =
  | { kind: "media"; path: string; mediaType: "video" | "audio"; screenshotAuthorized: boolean }
  | { kind: "timed-subtitles"; path: string; format: "vtt" | "srt"; provenance: "platform" | "user" }
  | { kind: "text"; text: string; path?: string; provenance: "platform-api" | "web" | "local" | "original" | "exported" }
  | { kind: "document"; path: string; format: DocumentFormat; provenance: "original" | "exported"; structure?: StructuredDocument };
```

Add `.pptx`, `.xlsx`, `.png`, `.jpg`, `.jpeg`, `.tif`, `.tiff`, and `.webp` to explicitly supported document extensions. Local images become `format: "image"` with an empty structure marked `DOCUMENT_STRUCTURE_DEGRADED`; Task 5 will convert available OCR text into evidence. Local connectors still reject symlinks/junctions and verify copies by hash. Baidu uses the same extension allowlist and size limits for primary files and sidecar notes.

- [ ] **Step 5: Run the focused tests and verify GREEN**

Run: `npm test -- tests/sources/openxml.test.ts tests/sources/documents.test.ts tests/sources/local.test.ts tests/sources/baidu.test.ts`

Expected: PASS with no network calls and no new dependency downloads.

- [ ] **Step 6: Commit the expanded built-in document path**

```bash
git add multi-source-content-summarizer-skill/src/sources/openxml.ts multi-source-content-summarizer-skill/src/sources/documents.ts multi-source-content-summarizer-skill/src/sources/local/connector.ts multi-source-content-summarizer-skill/src/sources/baidu/connector.ts multi-source-content-summarizer-skill/src/domain/contracts.ts multi-source-content-summarizer-skill/tests/sources/openxml.test.ts multi-source-content-summarizer-skill/tests/sources/documents.test.ts multi-source-content-summarizer-skill/tests/sources/local.test.ts multi-source-content-summarizer-skill/tests/sources/baidu.test.ts
git commit -m "feat: add bounded OpenXML and image document inputs"
```

---

### Task 4: Word-Level Timing and Alignment Metadata

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/ai/transcription.ts`
- Modify: `multi-source-content-summarizer-skill/tests/ai/providers.test.ts`

**Interfaces:**
- Consumes: provider `verbose_json` segments and optional top-level words.
- Produces: `TranscriptSegment[]` with chunk-adjusted words, anonymous speakers, confidence, and alignment status.

- [ ] **Step 1: Write failing word alignment tests**

```ts
it("offsets word timestamps across audio chunks and attaches words to overlapping segments", async () => {
  client.audio.transcriptions.create
    .mockResolvedValueOnce({ duration: 2, segments: [{ start: 0, end: 2, text: "first" }], words: [{ start: 0.5, end: 1, word: "first" }] })
    .mockResolvedValueOnce({ duration: 2, segments: [{ start: 0, end: 2, text: "second", speaker: "speaker-7" }], words: [{ start: 0.25, end: 1, word: "second" }] });
  const result = await provider.transcribe({ mediaPath, signal });
  expect(result[1]).toMatchObject({ startMs: 2_000, endMs: 4_000, speaker: "SPEAKER_01", alignment: "native", words: [{ startMs: 2_250, endMs: 3_000, text: "second" }] });
});

it("keeps valid segment timing when words are absent", async () => {
  client.audio.transcriptions.create.mockResolvedValue({ segments: [{ start: 0, end: 1, text: "segment only" }] });
  expect(await provider.transcribe({ mediaPath, signal })).toEqual([expect.objectContaining({ alignment: "unavailable", text: "segment only" })]);
});
```

- [ ] **Step 2: Run provider tests and verify RED**

Run: `npm test -- tests/ai/providers.test.ts`

Expected: FAIL because words and alignment metadata are not parsed and only segment timestamps are requested.

- [ ] **Step 3: Implement bounded word parsing and speaker anonymization**

```ts
const wordSchema = z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative(), word: z.string().trim().min(1), probability: z.number().min(0).max(1).optional() }).refine((value) => value.end >= value.start);
const responseSchema = z.object({ segments: z.array(segmentSchema), words: z.array(wordSchema).max(2_000_000).optional(), duration: z.number().finite().positive().optional() });

function anonymousSpeaker(value: string | undefined, speakers: Map<string, string>): string | undefined {
  if (!value) return undefined;
  if (!speakers.has(value)) speakers.set(value, `SPEAKER_${String(speakers.size + 1).padStart(2, "0")}`);
  return speakers.get(value)!;
}
```

Add `wordTimestamps?: boolean` to `TranscriptionOptions`, defaulting to `true`, and request `timestamp_granularities: ["segment", "word"]` only when enabled. If a provider explicitly rejects word granularity as an unsupported request, retry that chunk once with segment granularity; do not use this fallback for authentication, rate-limit, abort, timeout, or server errors. Add each chunk offset to segment and word times. Attach a word to the segment with the largest overlap; discard words outside every segment. Keep sentence segments usable when word output is absent or invalid. Never infer a real-world identity from a speaker label.

- [ ] **Step 4: Run provider tests and verify GREEN**

Run: `npm test -- tests/ai/providers.test.ts`

Expected: PASS, including chunking, retry, abort, malformed WAV, and invalid provider-response tests.

- [ ] **Step 5: Commit transcription detail support**

```bash
git add multi-source-content-summarizer-skill/src/ai/transcription.ts multi-source-content-summarizer-skill/tests/ai/providers.test.ts
git commit -m "feat: preserve word timing and speaker evidence"
```

---

### Task 5: Normalize All Inputs into One Evidence Bundle

**Files:**
- Create: `multi-source-content-summarizer-skill/src/evidence/normalize.ts`
- Modify: `multi-source-content-summarizer-skill/tests/evidence/normalize.test.ts`
- Modify: `multi-source-content-summarizer-skill/src/runtime/default.ts`
- Modify: `multi-source-content-summarizer-skill/tests/runtime/default.test.ts`

**Interfaces:**
- Consumes: `SourceDescriptor`, `AcquiredSource`, `TranscriptSegment[]`, `FrameEvidence[]`, optional injected `OcrEngine`.
- Produces: `buildEvidenceBundle(input): Promise<EvidenceBundle>` and one evidence bundle per summary call.

- [ ] **Step 1: Write failing normalization tests**

```ts
it("normalizes document blocks, words, frames, OCR, and source text without local paths", async () => {
  const bundle = await buildEvidenceBundle({ source, acquired, transcript, frames, signal });
  expect(bundle.items.map((item) => item.kind)).toEqual(expect.arrayContaining(["document-paragraph", "transcript-segment", "transcript-word", "frame", "ocr", "platform-text"]));
  expect(JSON.stringify(bundle)).not.toContain(jobDirectory);
  expect(new Set(bundle.items.map((item) => item.id)).size).toBe(bundle.items.length);
});

it("records degraded image OCR without failing unrelated text evidence", async () => {
  const bundle = await buildEvidenceBundle({ source, acquired: imageAcquired, transcript: [], frames: [], signal, ocrEngine: rejectingOcr });
  expect(bundle.degraded).toEqual([expect.objectContaining({ code: "DOCUMENT_STRUCTURE_DEGRADED" })]);
});
```

- [ ] **Step 2: Run normalization tests and verify RED**

Run: `npm test -- tests/evidence/normalize.test.ts tests/runtime/default.test.ts`

Expected: FAIL because `buildEvidenceBundle` and runtime evidence injection are missing.

- [ ] **Step 3: Implement deterministic normalization**

```ts
export async function buildEvidenceBundle(input: BuildEvidenceInput): Promise<EvidenceBundle> {
  const sourceId = stableSourceId(input.source);
  const items = [
    ...documentEvidence(sourceId, input.acquired.artifacts ?? []),
    ...transcriptEvidence(sourceId, input.transcript),
    ...frameEvidence(sourceId, input.frames),
    ...textEvidence(sourceId, input.acquired),
  ];
  const unique = new Map(items.map((item) => [item.id, item]));
  return { sourceId, items: [...unique.values()].sort(compareEvidence), degraded: collectDegradation(input.acquired) };
}
```

Implement the private helpers with these exact signatures:

```ts
function stableSourceId(source: SourceDescriptor): string;
function documentEvidence(sourceId: string, artifacts: readonly AcquisitionArtifact[]): EvidenceItem[];
function transcriptEvidence(sourceId: string, transcript: readonly TranscriptSegment[]): EvidenceItem[];
function frameEvidence(sourceId: string, frames: readonly FrameEvidence[]): EvidenceItem[];
function textEvidence(sourceId: string, acquired: AcquiredSource): EvidenceItem[];
function collectDegradation(acquired: AcquiredSource): EvidenceBundle["degraded"];
function compareEvidence(left: EvidenceItem, right: EvidenceItem): number;
```

Use source kind, content ID, and the best available version value to form `sourceId`. Map structured blocks without copying source paths. Convert frame paths only to `retainedAssetPath`; the model-safe representation replaces the path with the evidence ID. Run direct-image OCR only through an injected existing `OcrEngine`; catch OCR unavailability as degradation, but propagate aborts and unsafe-path errors.

- [ ] **Step 4: Pass the bundle to the summary provider**

Extend `SummaryProvider.summarize` input with `evidence?: EvidenceBundle` and `RuntimeDependencies` with `documentOcrEngine?: OcrEngine`. In `runtime/default.ts`, build the bundle once in `summarize`, pass it to the provider, and leave the legacy transcript/frame/source-text fields present until Task 6 completes migration. When an image document is present and no engine was injected, construct the existing `createTesseractCliOcrEngine()` lazily; do not run Tesseract for non-image sources.

- [ ] **Step 5: Run normalization and runtime tests and verify GREEN**

Run: `npm test -- tests/evidence/normalize.test.ts tests/runtime/default.test.ts`

Expected: PASS; the runtime summary provider receives one stable bundle and no local source path appears in its serialized items.

- [ ] **Step 6: Commit evidence normalization**

```bash
git add multi-source-content-summarizer-skill/src/evidence/normalize.ts multi-source-content-summarizer-skill/src/domain/contracts.ts multi-source-content-summarizer-skill/src/runtime/default.ts multi-source-content-summarizer-skill/tests/evidence/normalize.test.ts multi-source-content-summarizer-skill/tests/runtime/default.test.ts
git commit -m "feat: normalize sources into evidence bundles"
```

---

### Task 6: Evidence-ID Summary Generation and Host Validation

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/ai/prompts.ts`
- Modify: `multi-source-content-summarizer-skill/src/ai/summary.ts`
- Modify: `multi-source-content-summarizer-skill/tests/ai/providers.test.ts`

**Interfaces:**
- Consumes: model-safe `EvidenceBundle` chunks.
- Produces: `SummaryResult` whose references contain a validated `evidenceId` and host-resolved locator fields.

- [ ] **Step 1: Write failing evidence-ID validation tests**

```ts
it("resolves a supplied evidence ID to trusted page and quote fields", async () => {
  client.responses.create.mockResolvedValue({ output_text: JSON.stringify(summaryWith("ev_page_1")) });
  const result = await provider.summarize({ ...baseInput, evidence: pageBundle });
  expect(result.abstractEvidence[0]).toEqual({ evidenceId: "ev_page_1", pageNumber: 3, blockId: "pdf-p3-b2", sourceQuote: "trusted text" });
});

it("rejects invented, model-derived-only, or locator-mutated evidence", async () => {
  client.responses.create.mockResolvedValue({ output_text: JSON.stringify(summaryWith("ev_missing")) });
  await expect(provider.summarize({ ...baseInput, evidence: pageBundle })).rejects.toMatchObject({ code: "AI_EVIDENCE_INVALID" });
});
```

- [ ] **Step 2: Run provider tests and verify RED**

Run: `npm test -- tests/ai/providers.test.ts`

Expected: FAIL because the response schema does not accept `evidenceId` and the provider does not resolve IDs.

- [ ] **Step 3: Change the model contract to IDs only**

```ts
const rawEvidenceSchema = z.object({ evidenceId: z.string().regex(/^ev_[a-f0-9]{32}$/) }).strict();
const evidenceJsonSchema = { type: "object", additionalProperties: false, required: ["evidenceId"], properties: { evidenceId: { type: "string", pattern: "^ev_[a-f0-9]{32}$" } } } as const;
```

Update `SUMMARY_INSTRUCTIONS` to state that every factual output cites one or more supplied `evidenceId` values and that locators, quotes, page numbers, timestamps, speakers, and paths must never be authored by the model.

- [ ] **Step 4: Implement evidence chunking and trusted resolution**

Send model-safe items shaped as `{ id, kind, text, locatorWithoutPath, confidence, provenance }`. Resolve each returned ID through a host-owned map. Reject absent IDs and `model-derived` items used as sole evidence for an extracted claim. Convert the trusted locator to `timestampMs`, `endTimestampMs`, `speaker`, `pageNumber`, `blockId`, and approved `framePath`; copy only a bounded exact quote from the evidence item.

Retain the current legacy summarization branch only when `input.evidence` is absent. The runtime path added in Task 5 always supplies evidence. After resolving the model result, set `processingNotes` from `input.evidence.degraded`, mapping each entry to `{ code, message, severity: "warning" }`; do not send these host-owned notes through the model response schema.

- [ ] **Step 5: Run provider tests and verify GREEN**

Run: `npm test -- tests/ai/providers.test.ts`

Expected: PASS for ID resolution, missing-ID rejection, chunk merging, legacy compatibility, prompt-injection boundaries, and model-input budgets.

- [ ] **Step 6: Commit evidence-grounded summaries**

```bash
git add multi-source-content-summarizer-skill/src/ai/prompts.ts multi-source-content-summarizer-skill/src/ai/summary.ts multi-source-content-summarizer-skill/tests/ai/providers.test.ts
git commit -m "feat: validate summaries against evidence IDs"
```

---

### Task 7: Checkpoint Compatibility and Restart Recovery

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/jobs/worker.ts`
- Modify: `multi-source-content-summarizer-skill/tests/jobs/worker.test.ts`
- Modify: `multi-source-content-summarizer-skill/tests/e2e/restart-recovery.test.ts`

**Interfaces:**
- Consumes: richer transcript segments, structured acquisition artifacts, and evidence-aware summary references.
- Produces: validated, restart-safe checkpoints with the existing job state sequence unchanged.

- [ ] **Step 1: Write failing checkpoint round-trip tests**

```ts
it("restores word timing, structure, and evidence IDs after restart", async () => {
  await firstWorker.runOnce(signalUntilAfterSummaryCheckpoint);
  const resumed = await secondWorker.runOnce(new AbortController().signal);
  expect(resumed?.state).toBe("completed");
  expect(summaryProvider).toHaveBeenCalledTimes(1);
  expect(outputAdapter.publish).toHaveBeenCalledWith(expect.objectContaining({
    summary: expect.objectContaining({ abstractEvidence: [expect.objectContaining({ evidenceId: expect.stringMatching(/^ev_/) })] }),
  }), expect.anything());
});
```

- [ ] **Step 2: Run worker recovery tests and verify RED**

Run: `npm test -- tests/jobs/worker.test.ts tests/e2e/restart-recovery.test.ts`

Expected: FAIL because checkpoint Zod schemas reject the new fields and document formats.

- [ ] **Step 3: Extend strict checkpoint schemas**

Add bounded schemas for words, alignment, structured document blocks, processing notes, degradation messages, and evidence references. Enforce `endMs >= startMs`, word containment within its segment, one-based pages, normalized bounding boxes, safe anonymous speaker strings, evidence-ID patterns, and maximum array/text sizes. Keep all schemas `.strict()` and keep the 64 MiB checkpoint integrity limit. Processing notes accept only `severity: "warning"` and bounded code/message strings.

Do not add a job state. Existing sequence remains `queued → acquiring → transcribing → analyzing → summarizing → publishing → completed`.

- [ ] **Step 4: Include trusted evidence references in version hashing**

The existing version hash already includes `summary`; assert in a regression test that changing a resolved page, block, time range, speaker, or evidence ID changes `versionHash`, while re-running byte-identical inputs remains idempotent.

- [ ] **Step 5: Run worker and recovery tests and verify GREEN**

Run: `npm test -- tests/jobs/worker.test.ts tests/e2e/restart-recovery.test.ts`

Expected: PASS with exactly one summary call after checkpoint recovery and no duplicate publication.

- [ ] **Step 6: Commit checkpoint compatibility**

```bash
git add multi-source-content-summarizer-skill/src/jobs/worker.ts multi-source-content-summarizer-skill/tests/jobs/worker.test.ts multi-source-content-summarizer-skill/tests/e2e/restart-recovery.test.ts
git commit -m "feat: checkpoint structured evidence safely"
```

---

### Task 8: Obsidian Page, Block, Time-Range, and Speaker Citations

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/outputs/templates.ts`
- Modify: `multi-source-content-summarizer-skill/src/outputs/obsidian.ts`
- Modify: `multi-source-content-summarizer-skill/tests/outputs/obsidian.test.ts`

**Interfaces:**
- Consumes: host-resolved `EvidenceReference` values.
- Produces: escaped Markdown citations and a verified receipt that retains cited attachments only.

- [ ] **Step 1: Write failing citation rendering tests**

```ts
it("renders trusted document and media evidence without exposing local paths", async () => {
  summary.abstractEvidence = [
    { evidenceId: "ev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", pageNumber: 4, blockId: "pdf-p4-b2", sourceQuote: "document fact" },
    { evidenceId: "ev_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", timestampMs: 61_000, endTimestampMs: 64_000, speaker: "SPEAKER_01", sourceQuote: "spoken fact" },
  ];
  const receipt = await adapter.publish({ source, summary, signal }, context);
  const note = readFileSync(receipt.sourceNote, "utf8");
  expect(note).toContain("第 4 页 · pdf\-p4\-b2");
  expect(note).toContain("00:01:01–00:01:04 · SPEAKER\_01");
  expect(note).not.toContain(evidenceDirectory);
});

it("renders host-owned degradation notes separately from factual evidence", async () => {
  summary.processingNotes = [{ code: "DOCUMENT_STRUCTURE_DEGRADED", message: "Page 2 contained no readable text", severity: "warning" }];
  const receipt = await adapter.publish({ source, summary, signal }, context);
  expect(readFileSync(receipt.sourceNote, "utf8")).toContain("## 处理说明");
});
```

- [ ] **Step 2: Run Obsidian tests and verify RED**

Run: `npm test -- tests/outputs/obsidian.test.ts`

Expected: FAIL because page/block/time-range/speaker fields are not rendered.

- [ ] **Step 3: Implement trusted citation formatting**

```ts
function evidenceLocation(evidence: EvidenceReference): string[] {
  if (evidence.pageNumber !== undefined) return [`第 ${evidence.pageNumber} 页`, ...(evidence.blockId ? [safeMarkdown(evidence.blockId)] : [])];
  if (evidence.timestampMs !== undefined) return [evidence.endTimestampMs === undefined ? timestamp(evidence.timestampMs) : `${timestamp(evidence.timestampMs)}–${timestamp(evidence.endTimestampMs)}`, ...(evidence.speaker ? [safeMarkdown(evidence.speaker)] : [])];
  return [];
}
```

Prefix every rendered citation with the escaped `evidenceId`, then append the trusted location and quote. Render host-owned `processingNotes` in a separate `## 处理说明` section and never present them as source claims. Validate `evidenceId`, one-based pages, block IDs, ordered finite times, anonymous speaker labels, exact quotes, processing-note bounds, and task-owned frame paths before creating output. Continue copying only frame paths that are actually referenced by the final summary. Do not persist document source paths.

- [ ] **Step 4: Run Obsidian tests and verify GREEN**

Run: `npm test -- tests/outputs/obsidian.test.ts`

Expected: PASS, including attachment hash, path race, idempotency, frontmatter escaping, broken-link, and invalid timestamp tests.

- [ ] **Step 5: Commit evidence-aware Obsidian output**

```bash
git add multi-source-content-summarizer-skill/src/outputs/templates.ts multi-source-content-summarizer-skill/src/outputs/obsidian.ts multi-source-content-summarizer-skill/tests/outputs/obsidian.test.ts
git commit -m "feat: publish page and aligned media citations"
```

---

### Task 9: Processing Configuration and Doctor Capability Matrix

**Files:**
- Modify: `multi-source-content-summarizer-skill/src/config/schema.ts`
- Modify: `multi-source-content-summarizer-skill/src/config/load.ts`
- Modify: `multi-source-content-summarizer-skill/src/cli/doctor.ts`
- Modify: `multi-source-content-summarizer-skill/src/cli/setup.ts`
- Modify: `multi-source-content-summarizer-skill/src/cli/prompts.ts`
- Modify: `multi-source-content-summarizer-skill/tests/config/load.test.ts`
- Modify: `multi-source-content-summarizer-skill/tests/cli/doctor.test.ts`
- Modify: `multi-source-content-summarizer-skill/tests/cli/setup.test.ts`

**Interfaces:**
- Consumes: optional `processing` YAML section.
- Produces: safe defaults, explicit disabled capabilities, and non-secret doctor entries.

- [ ] **Step 1: Write failing configuration and doctor tests**

```ts
it("defaults to the built-in document provider, optional word timestamps, and disabled diarization", () => {
  expect(parseConfig(validConfig).processing).toEqual({
    documents: { provider: "builtin", complexLayoutFallback: "disabled", imageOcr: "optional" },
    transcription: { wordTimestamps: "optional", diarization: "disabled" },
  });
});

it("reports blocked external providers as disabled without probing a binary", async () => {
  const report = await runDoctor(configWithBuiltins, probes);
  expect(report).toEqual(expect.arrayContaining([
    expect.objectContaining({ capability: "processing:documents:builtin", status: "available", verified: true }),
    expect.objectContaining({ capability: "processing:image-ocr", status: "available", verified: true }),
    expect.objectContaining({ capability: "processing:diarization", status: "disabled" }),
  ]));
  expect(probes.binary).not.toHaveBeenCalledWith("docling", expect.anything(), expect.anything(), expect.anything());
  expect(probes.binary).not.toHaveBeenCalledWith("whisperx", expect.anything(), expect.anything(), expect.anything());
});
```

- [ ] **Step 2: Run config and CLI tests and verify RED**

Run: `npm test -- tests/config/load.test.ts tests/cli/doctor.test.ts tests/cli/setup.test.ts`

Expected: FAIL because `processing` defaults and capability entries do not exist.

- [ ] **Step 3: Add strict processing configuration**

```ts
processing: z.object({
  documents: z.object({ provider: z.literal("builtin").default("builtin"), complexLayoutFallback: z.literal("disabled").default("disabled"), imageOcr: z.enum(["disabled", "optional"]).default("optional") }).strict().default({}),
  transcription: z.object({ wordTimestamps: z.enum(["disabled", "optional"]).default("optional"), diarization: z.literal("disabled").default("disabled") }).strict().default({}),
}).strict().default({}),
```

Unknown providers fail configuration parsing. Wire `wordTimestamps !== "disabled"` into `createTranscriptionProvider`. The setup wizard explains that Docling/WhisperX are unavailable under the current security policy and does not offer to install them. `doctor` reports built-in structure parsing, optional word timing, optional Tesseract image OCR, and disabled diarization without exposing keys or executing blocked binaries. Tesseract is probed only when image OCR is optional; its absence degrades image documents and does not disable text documents.

- [ ] **Step 4: Run config and CLI tests and verify GREEN**

Run: `npm test -- tests/config/load.test.ts tests/cli/doctor.test.ts tests/cli/setup.test.ts tests/smoke/cli.test.ts`

Expected: PASS and doctor output contains no local path, API key, or blocked executable invocation.

- [ ] **Step 5: Commit configuration and diagnostics**

```bash
git add multi-source-content-summarizer-skill/src/config/schema.ts multi-source-content-summarizer-skill/src/config/load.ts multi-source-content-summarizer-skill/src/cli/doctor.ts multi-source-content-summarizer-skill/src/cli/setup.ts multi-source-content-summarizer-skill/src/cli/prompts.ts multi-source-content-summarizer-skill/tests/config/load.test.ts multi-source-content-summarizer-skill/tests/cli/doctor.test.ts multi-source-content-summarizer-skill/tests/cli/setup.test.ts
git commit -m "feat: expose safe evidence processing capabilities"
```

---

### Task 10: End-to-End Evidence, Cleanup, and Operator Documentation

**Files:**
- Modify: `multi-source-content-summarizer-skill/tests/e2e/local-video.test.ts`
- Create: `multi-source-content-summarizer-skill/tests/e2e/local-document.test.ts`
- Modify: `multi-source-content-summarizer-skill/tests/runtime/default.test.ts`
- Modify: `multi-source-content-summarizer-skill/README.md`
- Modify: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md`

**Interfaces:**
- Consumes: the completed phase-one runtime.
- Produces: executable acceptance coverage and operator guidance; no change to active Skill behavior in this task.

- [ ] **Step 1: Write failing local-document end-to-end test**

```ts
it("publishes page-cited document evidence and removes the temporary source copy", async () => {
  const job = await runtime.service.create("local", documentPath, request, signal);
  await runtime.worker.runOnce(signal);
  const completed = runtime.service.get(job.id)!;
  expect(completed.state).toBe("completed");
  const sourceFiles = readdirSync(path.join(vaultPath, "_staging", "Inbox", "Sources"));
  const note = readFileSync(path.join(vaultPath, "_staging", "Inbox", "Sources", sourceFiles[0]!), "utf8");
  expect(note).toContain("第 1 页");
  expect(note).toMatch(/ev_[a-f0-9]{32}/);
  expect(existsSync(path.join(cacheRoot, job.id, "local-source.pdf"))).toBe(false);
});
```

Add a video case that verifies a time range and optional anonymous speaker, plus a degraded scanned-document case that completes with an explicit degradation note instead of a fabricated page transcription.

- [ ] **Step 2: Run end-to-end tests and verify RED**

Run: `npm test -- tests/e2e/local-document.test.ts tests/e2e/local-video.test.ts`

Expected: FAIL until the phase-one paths work together and cleanup preserves only cited attachments.

- [ ] **Step 3: Make the smallest integration corrections required by the failing tests**

Changes are restricted to already-listed phase-one files. Do not broaden source authorization, add providers, or add dependencies. If a failure exposes a defect, first add the smallest focused regression assertion to that component's test before changing production code.

- [ ] **Step 4: Document exact supported and degraded behavior**

Update README and setup reference with:

- supported local/Baidu document extensions;
- built-in versus blocked external Provider status;
- page/block and time-range citation examples;
- subtitles-first behavior;
- optional word timing and disabled diarization default;
- scanned/complex-layout degradation semantics;
- temporary-file deletion and retained screenshot rules;
- commands for `setup`, `doctor`, worker, and tests.

Do not edit `SKILL.md` in phase one. Skill instruction changes belong to the later Skill optimization phase, where behavioral baseline and post-edit agent tests can be run under explicit subagent authorization.

- [ ] **Step 5: Run the full verification suite and verify GREEN**

Run: `npm run build`

Expected: exit code 0 with no TypeScript errors.

Run: `npm run validate:skill`

Expected: exit code 0.

Run: `npm test`

Expected: all tests pass; only pre-existing explicitly skipped tests may remain skipped.

Run: `npm run test:e2e`

Expected: all enabled end-to-end tests pass.

Run: `git diff --check`

Expected: no output and exit code 0.

- [ ] **Step 6: Commit phase-one acceptance and documentation**

```bash
git add multi-source-content-summarizer-skill/tests/e2e/local-document.test.ts multi-source-content-summarizer-skill/tests/e2e/local-video.test.ts multi-source-content-summarizer-skill/tests/runtime/default.test.ts multi-source-content-summarizer-skill/README.md multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md
git commit -m "docs: complete unified evidence layer rollout"
```

---

## Phase-One Completion Gate

Phase one is complete only when all ten task commits exist, the working tree is clean, the full verification commands above pass in a fresh run, no new dependency appears in `package.json` or `package-lock.json`, and no Docling/WhisperX executable or package has been installed or enabled. Publish or merge decisions are handled separately after code review.

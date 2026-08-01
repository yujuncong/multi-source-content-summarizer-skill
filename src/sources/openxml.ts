import { stat } from "node:fs/promises";
import path from "node:path";

import { JSDOM } from "jsdom";
import { open, type Entry, type ZipFile } from "yauzl";

import type { StructuredDocument } from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import type { DocumentLimits } from "./documents.js";

interface ConfiguredLimits {
  maxInputBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxPages: number;
  maxTextChars: number;
}

function configure(input: DocumentLimits): ConfiguredLimits {
  return {
    maxInputBytes: input.maxInputBytes ?? 32 * 1024 * 1024,
    maxUncompressedBytes: input.maxUncompressedBytes ?? 64 * 1024 * 1024,
    maxEntries: input.maxEntries ?? 2_000,
    maxPages: input.maxPages ?? 200,
    maxTextChars: input.maxTextChars ?? 4_000_000,
  };
}

function failure(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, retryable: false, publicMessage: message, cause });
}

function normalizeText(value: string | null | undefined): string {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}

function parseXml(xml: string): Document {
  const document = new JSDOM(xml, { contentType: "text/xml" }).window.document;
  if (document.getElementsByTagName("parsererror").length > 0) {
    throw failure("DOCUMENT_INVALID", "OpenXML document contained invalid XML");
  }
  return document;
}

function elementsByLocalName(root: ParentNode, name: string): Element[] {
  return Array.from(root.querySelectorAll("*")).filter((element) => element.localName === name);
}

async function readEntry(
  zip: ZipFile,
  entry: Entry,
  maximumBytes: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(failure("DOCUMENT_INVALID", "OpenXML entry could not be read", error));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maximumBytes) {
          stream.destroy(failure("DOCUMENT_TOO_LARGE", "OpenXML entry exceeded its safety limit"));
          return;
        }
        chunks.push(chunk);
      });
      stream.once("error", reject);
      stream.once("end", () => resolve(Buffer.concat(chunks, size)));
    });
  });
}

async function readBoundedZipEntries(
  file: string,
  configured: ConfiguredLimits,
): Promise<Map<string, Buffer>> {
  const info = await stat(file).catch((cause) => {
    throw failure("DOCUMENT_INVALID", "OpenXML document was invalid", cause);
  });
  if (!info.isFile() || info.size > configured.maxInputBytes) {
    throw failure("DOCUMENT_TOO_LARGE", "OpenXML document exceeded its input limit");
  }

  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    let zip: ZipFile | undefined;
    let settled = false;
    let entriesSeen = 0;
    let uncompressedBytes = 0;
    let xmlBytes = 0;
    const entries = new Map<string, Buffer>();
    const done = (error?: unknown) => {
      if (settled) return;
      settled = true;
      zip?.close();
      error ? reject(error) : resolve(entries);
    };

    open(file, { lazyEntries: true, autoClose: false }, (error, opened) => {
      if (error || !opened) {
        done(failure("DOCUMENT_INVALID", "OpenXML document was invalid", error));
        return;
      }
      zip = opened;
      opened.on("error", (cause) =>
        done(failure("DOCUMENT_INVALID", "OpenXML document was invalid", cause)),
      );
      opened.on("end", () => done());
      opened.on("entry", (entry: Entry) => {
        void (async () => {
          entriesSeen += 1;
          uncompressedBytes += entry.uncompressedSize;
          const original = entry.fileName.replace(/\\/g, "/");
          const normalized = path.posix.normalize(original);
          if (entriesSeen > configured.maxEntries || uncompressedBytes > configured.maxUncompressedBytes) {
            throw failure("DOCUMENT_TOO_LARGE", "OpenXML archive exceeded its extraction limit");
          }
          if (
            (entry.generalPurposeBitFlag & 1) !== 0 ||
            original.includes("\0") ||
            original.startsWith("/") ||
            /^[a-z]:\//i.test(original) ||
            original !== normalized ||
            normalized === ".." ||
            normalized.startsWith("../")
          ) {
            throw failure("DOCUMENT_INVALID", "OpenXML archive contained an unsafe entry");
          }
          if (original.endsWith("/")) {
            opened.readEntry();
            return;
          }
          if (entries.has(normalized)) {
            throw failure("DOCUMENT_INVALID", "OpenXML archive contained duplicate entries");
          }
          if (normalized.toLowerCase().endsWith(".xml")) {
            xmlBytes += entry.uncompressedSize;
            if (xmlBytes > configured.maxTextChars) {
              throw failure("DOCUMENT_TOO_LARGE", "OpenXML XML exceeded its text budget");
            }
          }
          entries.set(
            normalized,
            await readEntry(opened, entry, configured.maxUncompressedBytes),
          );
          opened.readEntry();
        })().catch(done);
      });
      opened.readEntry();
    });
  });
}

function parsePresentation(
  entries: Map<string, Buffer>,
  configured: ConfiguredLimits,
): StructuredDocument {
  const slides = [...entries.entries()]
    .map(([name, body]) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return match ? { number: Number(match[1]), body } : undefined;
    })
    .filter((slide): slide is { number: number; body: Buffer } => slide !== undefined)
    .sort((left, right) => left.number - right.number);
  if (slides.length === 0) {
    throw failure("DOCUMENT_INVALID", "PPTX contained no slides");
  }
  if (slides.length > configured.maxPages) {
    throw failure("DOCUMENT_TOO_LARGE", "PPTX exceeded its slide limit");
  }

  const blocks: StructuredDocument["blocks"] = [];
  const degraded: StructuredDocument["degraded"] = [];
  for (const [index, slide] of slides.entries()) {
    const document = parseXml(slide.body.toString("utf8"));
    const text = normalizeText(
      elementsByLocalName(document, "t")
        .map((node) => node.textContent)
        .join(" "),
    );
    const pageNumber = index + 1;
    if (!text) {
      degraded.push({
        code: "DOCUMENT_STRUCTURE_DEGRADED",
        message: `PPTX slide ${pageNumber} contained no readable text`,
      });
      continue;
    }
    blocks.push({
      blockId: `pptx-p${pageNumber}-b1`,
      kind: "paragraph",
      pageNumber,
      text,
    });
  }
  const text = blocks.flatMap((block) => (block.text ? [block.text] : [])).join("\n");
  if (!text) throw failure("DOCUMENT_INVALID", "PPTX contained no readable text");
  if (text.length > configured.maxTextChars) {
    throw failure("DOCUMENT_TOO_LARGE", "PPTX text exceeded its safety limit");
  }
  return { format: "pptx", text, blocks, degraded };
}

function parseSharedStrings(entries: Map<string, Buffer>): string[] {
  const body = entries.get("xl/sharedStrings.xml");
  if (!body) return [];
  const document = parseXml(body.toString("utf8"));
  return elementsByLocalName(document, "si").map((item) =>
    normalizeText(
      elementsByLocalName(item, "t")
        .map((node) => node.textContent)
        .join(" "),
    ),
  );
}

function parseWorkbook(
  entries: Map<string, Buffer>,
  configured: ConfiguredLimits,
): StructuredDocument {
  const sheets = [...entries.entries()]
    .map(([name, body]) => {
      const match = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name);
      return match ? { number: Number(match[1]), body } : undefined;
    })
    .filter((sheet): sheet is { number: number; body: Buffer } => sheet !== undefined)
    .sort((left, right) => left.number - right.number);
  if (sheets.length === 0) throw failure("DOCUMENT_INVALID", "XLSX contained no worksheets");
  if (sheets.length > configured.maxPages) {
    throw failure("DOCUMENT_TOO_LARGE", "XLSX exceeded its worksheet limit");
  }

  const sharedStrings = parseSharedStrings(entries);
  const blocks: StructuredDocument["blocks"] = [];
  const degraded: StructuredDocument["degraded"] = [];
  for (const sheet of sheets) {
    const document = parseXml(sheet.body.toString("utf8"));
    const rows: string[] = [];
    const references: string[] = [];
    for (const row of elementsByLocalName(document, "row")) {
      const values: string[] = [];
      for (const cell of Array.from(row.children).filter((node) => node.localName === "c")) {
        const reference = cell.getAttribute("r");
        if (reference) references.push(reference);
        const type = cell.getAttribute("t");
        const valueNode = Array.from(cell.children).find((node) => node.localName === "v");
        const inlineNodes = elementsByLocalName(cell, "t");
        const raw = normalizeText(
          type === "inlineStr"
            ? inlineNodes.map((node) => node.textContent).join(" ")
            : valueNode?.textContent,
        );
        if (type === "s") {
          const index = Number(raw);
          values.push(Number.isInteger(index) ? (sharedStrings[index] ?? "") : "");
        } else {
          values.push(raw);
        }
      }
      if (values.some(Boolean)) rows.push(values.join("\t"));
    }
    const text = rows.join("\n");
    if (!text) {
      degraded.push({
        code: "DOCUMENT_STRUCTURE_DEGRADED",
        message: `XLSX worksheet ${sheet.number} contained no readable cells`,
      });
      continue;
    }
    const first = references[0] ?? "A1";
    const last = references.at(-1) ?? first;
    blocks.push({
      blockId: `xlsx-sheet${sheet.number}-${first}:${last}`,
      kind: "table",
      pageNumber: sheet.number,
      text,
    });
  }
  const text = blocks.flatMap((block) => (block.text ? [block.text] : [])).join("\n");
  if (!text) throw failure("DOCUMENT_INVALID", "XLSX contained no readable cells");
  if (text.length > configured.maxTextChars) {
    throw failure("DOCUMENT_TOO_LARGE", "XLSX text exceeded its safety limit");
  }
  return { format: "xlsx", text, blocks, degraded };
}

export async function extractOpenXmlDocument(
  file: string,
  format: "pptx" | "xlsx",
  input: DocumentLimits = {},
): Promise<StructuredDocument> {
  const configured = configure(input);
  try {
    const entries = await readBoundedZipEntries(file, configured);
    return format === "pptx"
      ? parsePresentation(entries, configured)
      : parseWorkbook(entries, configured);
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw failure("DOCUMENT_INVALID", "OpenXML document was invalid", cause);
  }
}

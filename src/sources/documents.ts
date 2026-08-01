import { stat } from "node:fs/promises";
import path from "node:path";

import { JSDOM } from "jsdom";
import * as mammoth from "mammoth";
import { open, type Entry, type ZipFile } from "yauzl";

import type {
  DocumentBlock,
  DocumentFormat,
  StructuredDocument,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { extractOpenXmlDocument } from "./openxml.js";

export interface DocumentLimits {
  maxInputBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
  maxPages?: number;
  maxTextChars?: number;
}

interface ConfiguredDocumentLimits {
  maxInputBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxPages: number;
  maxTextChars: number;
}

function failure(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, retryable: false, publicMessage: message, cause });
}

function limits(input: DocumentLimits): ConfiguredDocumentLimits {
  return {
    maxInputBytes: input.maxInputBytes ?? 32 * 1024 * 1024,
    maxUncompressedBytes: input.maxUncompressedBytes ?? 64 * 1024 * 1024,
    maxEntries: input.maxEntries ?? 2_000,
    maxPages: input.maxPages ?? 200,
    maxTextChars: input.maxTextChars ?? 4_000_000,
  };
}

function appendText(current: string, value: string, maximum: number): string {
  const next = current ? `${current}\n${value}` : value;
  if (next.length > maximum) {
    throw failure("DOCUMENT_TOO_LARGE", "Document text exceeded its safety limit");
  }
  return next;
}

async function preflightDocx(
  file: string,
  maximumBytes: number,
  maximumEntries: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let zip: ZipFile | undefined;
    let total = 0;
    let entries = 0;
    let settled = false;
    const done = (error?: unknown) => {
      if (settled) return;
      settled = true;
      zip?.close();
      error ? reject(error) : resolve();
    };
    open(file, { lazyEntries: true, autoClose: false }, (error, opened) => {
      if (error || !opened) {
        done(failure("DOCUMENT_INVALID", "DOCX note was invalid", error));
        return;
      }
      zip = opened;
      opened.on("error", (cause) =>
        done(failure("DOCUMENT_INVALID", "DOCX note was invalid", cause)),
      );
      opened.on("end", () => done());
      opened.on("entry", (entry: Entry) => {
        entries += 1;
        total += entry.uncompressedSize;
        const normalized = path.posix.normalize(entry.fileName.replace(/\\/g, "/"));
        if (entries > maximumEntries || total > maximumBytes) {
          done(
            failure(
              "DOCUMENT_TOO_LARGE",
              "DOCX note exceeded its extraction safety limit",
            ),
          );
          return;
        }
        if (
          (entry.generalPurposeBitFlag & 1) !== 0 ||
          normalized.startsWith("../") ||
          normalized.startsWith("/") ||
          normalized.includes("\0")
        ) {
          done(failure("DOCUMENT_INVALID", "DOCX note was invalid"));
          return;
        }
        opened.readEntry();
      });
      opened.readEntry();
    });
  });
}

function normalizeText(value: string | null | undefined): string {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

async function extractPdf(
  file: string,
  configured: ConfiguredDocumentLimits,
): Promise<StructuredDocument> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfOptions = {
    url: file,
    password: "",
    isEvalSupported: false,
    useSystemFonts: false,
    stopAtErrors: true,
  } as unknown as Parameters<typeof getDocument>[0];
  const task = getDocument(pdfOptions);
  const document = await task.promise;
  const blocks: DocumentBlock[] = [];
  const degraded: StructuredDocument["degraded"] = [];
  let text = "";

  try {
    if (document.numPages < 1) {
      throw failure("DOCUMENT_INVALID", "PDF note contained no pages");
    }
    if (document.numPages > configured.maxPages) {
      throw failure("DOCUMENT_TOO_LARGE", "PDF note exceeded its page limit");
    }

    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const readable = content.items.filter(
          (item): item is typeof item & { str: string; transform: number[]; width: number; height: number } =>
            "str" in item && typeof item.str === "string" && normalizeText(item.str).length > 0,
        );
        const pageText = normalizeText(readable.map((item) => item.str).join(" "));
        if (!pageText) {
          degraded.push({
            code: "DOCUMENT_STRUCTURE_DEGRADED",
            message: `PDF page ${pageNumber} contained no readable text`,
          });
          continue;
        }

        let left = 1;
        let top = 1;
        let right = 0;
        let bottom = 0;
        for (const item of readable) {
          const x = item.transform[4] ?? 0;
          const y = item.transform[5] ?? 0;
          const width = Number.isFinite(item.width) ? item.width : 0;
          const height = Number.isFinite(item.height)
            ? item.height
            : Math.abs(item.transform[3] ?? 0);
          left = Math.min(left, clampUnit(x / viewport.width));
          right = Math.max(right, clampUnit((x + width) / viewport.width));
          top = Math.min(top, clampUnit((viewport.height - y - height) / viewport.height));
          bottom = Math.max(bottom, clampUnit((viewport.height - y) / viewport.height));
        }

        blocks.push({
          blockId: `pdf-p${pageNumber}-b1`,
          kind: "paragraph",
          text: pageText,
          pageNumber,
          bbox: [left, top, right, bottom],
        });
        text = appendText(text, pageText, configured.maxTextChars);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await task.destroy();
  }

  if (!text) {
    throw failure("DOCUMENT_INVALID", "PDF note contained no readable text");
  }
  return { format: "pdf", text, blocks, degraded };
}

async function extractDocx(
  file: string,
  configured: ConfiguredDocumentLimits,
): Promise<StructuredDocument> {
  await preflightDocx(file, configured.maxUncompressedBytes, configured.maxEntries);
  const result = await mammoth.convertToHtml({ path: file });
  const document = new JSDOM(result.value).window.document;
  const blocks: DocumentBlock[] = [];

  for (const element of document.body.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,table,img")) {
    const tag = element.tagName.toLowerCase();
    if (tag === "p" && element.closest("li,table")) continue;
    if (tag === "li" && element.parentElement?.closest("li")) continue;
    if (tag === "img" && element.closest("table")) continue;

    const text = tag === "img" ? normalizeText(element.getAttribute("alt")) : normalizeText(element.textContent);
    const kind: DocumentBlock["kind"] = tag.startsWith("h")
      ? "heading"
      : tag === "li"
        ? "list"
        : tag === "table"
          ? "table"
          : tag === "img"
            ? "image"
            : "paragraph";
    if (!text && kind !== "image") continue;
    blocks.push({
      blockId: `docx-b${blocks.length + 1}`,
      kind,
      ...(text ? { text } : {}),
    });
  }

  let text = "";
  for (const block of blocks) {
    if (block.text) {
      text = appendText(text, block.text, configured.maxTextChars);
    }
  }
  if (!text) {
    throw failure("DOCUMENT_INVALID", "DOCX note contained no readable text");
  }

  return {
    format: "docx",
    text,
    blocks,
    degraded: result.messages.map((message) => ({
      code: "DOCUMENT_STRUCTURE_DEGRADED",
      message: normalizeText(message.message),
    })),
  };
}

export async function extractStructuredDocument(
  file: string,
  format: DocumentFormat,
  input: DocumentLimits = {},
): Promise<StructuredDocument> {
  const configured = limits(input);
  const info = await stat(file).catch((cause) => {
    throw failure("DOCUMENT_INVALID", "Document note was invalid", cause);
  });
  if (!info.isFile() || info.size > configured.maxInputBytes) {
    throw failure("DOCUMENT_TOO_LARGE", "Document note exceeded its safety limit");
  }

  try {
    if (format === "image") {
      return {
        format,
        text: "",
        blocks: [],
        degraded: [
          {
            code: "DOCUMENT_STRUCTURE_DEGRADED",
            message: "Image text requires the optional OCR capability",
          },
        ],
      };
    }
    if (format === "pptx" || format === "xlsx") {
      return await extractOpenXmlDocument(file, format, configured);
    }
    return format === "docx"
      ? await extractDocx(file, configured)
      : await extractPdf(file, configured);
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    const message = cause instanceof Error ? cause.message : "";
    if (/password|encrypted/i.test(message)) {
      throw failure("DOCUMENT_ENCRYPTED", "Encrypted document notes are not supported");
    }
    throw failure("DOCUMENT_INVALID", "Document note was invalid", cause);
  }
}

export async function extractDocumentText(
  file: string,
  format: "pdf" | "docx",
  input: DocumentLimits = {},
): Promise<string> {
  return (await extractStructuredDocument(file, format, input)).text;
}

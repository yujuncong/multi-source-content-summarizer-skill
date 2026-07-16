import { stat } from "node:fs/promises";
import path from "node:path";
import * as mammoth from "mammoth";
import { open, type Entry, type ZipFile } from "yauzl";
import { AppError } from "../domain/errors.js";

export interface DocumentLimits { maxInputBytes?: number; maxUncompressedBytes?: number; maxEntries?: number; maxPages?: number; maxTextChars?: number }
function failure(code: string, message: string, cause?: unknown): AppError { return new AppError({ code, retryable: false, publicMessage: message, cause }); }
function limits(input: DocumentLimits) { return { maxInputBytes: input.maxInputBytes ?? 32 * 1024 * 1024, maxUncompressedBytes: input.maxUncompressedBytes ?? 64 * 1024 * 1024, maxEntries: input.maxEntries ?? 2_000, maxPages: input.maxPages ?? 200, maxTextChars: input.maxTextChars ?? 4_000_000 }; }
function appendText(current: string, value: string, maximum: number): string { const next = current ? `${current}\n${value}` : value; if (next.length > maximum) throw failure("DOCUMENT_TOO_LARGE", "Document text exceeded its safety limit"); return next; }

async function preflightDocx(file: string, maximumBytes: number, maximumEntries: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let zip: ZipFile | undefined; let total = 0; let entries = 0; let settled = false;
    const done = (error?: unknown) => { if (settled) return; settled = true; zip?.close(); error ? reject(error) : resolve(); };
    open(file, { lazyEntries: true, autoClose: false }, (error, opened) => {
      if (error || !opened) { done(failure("DOCUMENT_INVALID", "DOCX note was invalid", error)); return; } zip = opened;
      opened.on("error", (cause) => done(failure("DOCUMENT_INVALID", "DOCX note was invalid", cause)));
      opened.on("end", () => done());
      opened.on("entry", (entry: Entry) => {
        entries += 1; total += entry.uncompressedSize;
        const normalized = path.posix.normalize(entry.fileName.replace(/\\/g, "/"));
        if (entries > maximumEntries || total > maximumBytes) { done(failure("DOCUMENT_TOO_LARGE", "DOCX note exceeded its extraction safety limit")); return; }
        if ((entry.generalPurposeBitFlag & 1) !== 0 || normalized.startsWith("../") || normalized.startsWith("/") || normalized.includes("\0")) { done(failure("DOCUMENT_INVALID", "DOCX note was invalid")); return; }
        opened.readEntry();
      });
      opened.readEntry();
    });
  });
}

export async function extractDocumentText(file: string, format: "pdf" | "docx", input: DocumentLimits = {}): Promise<string> {
  const configured = limits(input); const info = await stat(file).catch((cause) => { throw failure("DOCUMENT_INVALID", "Document note was invalid", cause); });
  if (!info.isFile() || info.size > configured.maxInputBytes) throw failure("DOCUMENT_TOO_LARGE", "Document note exceeded its safety limit");
  try {
    if (format === "docx") {
      await preflightDocx(file, configured.maxUncompressedBytes, configured.maxEntries);
      const result = await mammoth.extractRawText({ path: file }); const text = result.value.replace(/\s+/g, " ").trim();
      if (!text) throw failure("DOCUMENT_INVALID", "DOCX note contained no readable text");
      if (text.length > configured.maxTextChars) throw failure("DOCUMENT_TOO_LARGE", "Document text exceeded its safety limit");
      return text;
    }
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfOptions = { url: file, password: "", isEvalSupported: false, useSystemFonts: false, stopAtErrors: true } as unknown as Parameters<typeof getDocument>[0];
    const task = getDocument(pdfOptions); const document = await task.promise;
    try {
      if (document.numPages < 1) throw failure("DOCUMENT_INVALID", "PDF note contained no pages");
      if (document.numPages > configured.maxPages) throw failure("DOCUMENT_TOO_LARGE", "PDF note exceeded its page limit");
      let text = "";
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) { const page = await document.getPage(pageNumber); const content = await page.getTextContent(); const pageText = content.items.flatMap((item) => "str" in item && typeof item.str === "string" ? [item.str] : []).join(" ").replace(/\s+/g, " ").trim(); if (pageText) text = appendText(text, pageText, configured.maxTextChars); page.cleanup(); }
      if (!text) throw failure("DOCUMENT_INVALID", "PDF note contained no readable text"); return text;
    } finally { await task.destroy(); }
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    const message = cause instanceof Error ? cause.message : "";
    if (/password|encrypted/i.test(message)) throw failure("DOCUMENT_ENCRYPTED", "Encrypted document notes are not supported");
    throw failure("DOCUMENT_INVALID", "Document note was invalid", cause);
  }
}

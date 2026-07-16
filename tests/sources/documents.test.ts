import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { extractDocumentText } from "../../src/sources/documents.js";

function pdf(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, "\\$&");
  const bodies = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${escaped.length + 30} >>\nstream\nBT /F1 12 Tf 20 100 Td (${escaped}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let output = "%PDF-1.4\n"; const offsets = [0];
  bodies.forEach((body, index) => { offsets.push(Buffer.byteLength(output)); output += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(output); output += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\ntrailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}

async function docx(text: string): Promise<Buffer> {
  const zip = new JSZip(); zip.file("[Content_Types].xml", "<?xml version=\"1.0\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>"); zip.file("_rels/.rels", "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>"); zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`); return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

describe("bounded local document extraction", () => {
  it("extracts PDF and DOCX text locally", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mscs-docs-")); const pdfPath = path.join(root, "note.pdf"); const docxPath = path.join(root, "note.docx"); await writeFile(pdfPath, pdf("PDF NOTE EVIDENCE")); await writeFile(docxPath, await docx("DOCX NOTE EVIDENCE"));
    await expect(extractDocumentText(pdfPath, "pdf")).resolves.toContain("PDF NOTE EVIDENCE");
    await expect(extractDocumentText(docxPath, "docx")).resolves.toContain("DOCX NOTE EVIDENCE");
  });

  it("rejects malformed and over-limit documents before returning text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mscs-doc-bad-")); const malformed = path.join(root, "bad.pdf"); const hugeDocx = path.join(root, "huge.docx"); await writeFile(malformed, "not a pdf"); await writeFile(hugeDocx, await docx("x".repeat(20_000)));
    await expect(extractDocumentText(malformed, "pdf")).rejects.toMatchObject({ code: "DOCUMENT_INVALID" });
    await expect(extractDocumentText(hugeDocx, "docx", { maxUncompressedBytes: 1_024 })).rejects.toMatchObject({ code: "DOCUMENT_TOO_LARGE" });
  });
});

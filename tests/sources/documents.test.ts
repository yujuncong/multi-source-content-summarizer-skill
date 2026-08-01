import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { extractDocumentText, extractStructuredDocument } from "../../src/sources/documents.js";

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

async function structuredDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
    </Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
    </Relationships>`,
  );
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
      <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:qFormat/></w:style>
    </w:styles>`,
  );
  zip.file(
    "word/numbering.xml",
    `<?xml version="1.0"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
    </w:numbering>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Structured heading</w:t></w:r></w:p>
      <w:p><w:r><w:t>Structured paragraph</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Structured list item</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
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

  it("preserves PDF page and stable block locations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mscs-pdf-structure-"));
    const pdfPath = path.join(root, "structured.pdf");
    await writeFile(pdfPath, pdf("PDF STRUCTURED EVIDENCE"));

    const result = await extractStructuredDocument(pdfPath, "pdf", { maxPages: 5 });

    expect(result.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pageNumber: 1,
          blockId: "pdf-p1-b1",
          kind: "paragraph",
        }),
      ]),
    );
    expect(result.text).toBe(
      result.blocks
        .map((block) => block.text)
        .filter(Boolean)
        .join("\n"),
    );
  });

  it("preserves DOCX headings, lists, paragraphs, and tables", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mscs-docx-structure-"));
    const docxPath = path.join(root, "structured.docx");
    await writeFile(docxPath, await structuredDocx());

    const result = await extractStructuredDocument(docxPath, "docx");

    expect(result.blocks.map((block) => block.kind)).toEqual(
      expect.arrayContaining(["heading", "paragraph", "list", "table"]),
    );
    expect(result.blocks.every((block) => /^docx-b\d+$/.test(block.blockId))).toBe(true);
  });
});

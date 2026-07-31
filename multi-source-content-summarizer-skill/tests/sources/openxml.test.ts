import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { extractOpenXmlDocument } from "../../src/sources/openxml.js";

const limits = {
  maxInputBytes: 1024 * 1024,
  maxUncompressedBytes: 1024 * 1024,
  maxEntries: 100,
  maxPages: 20,
  maxTextChars: 100_000,
};

async function archive(
  files: Record<string, string>,
  name: string,
): Promise<string> {
  const zip = new JSZip();
  for (const [entry, contents] of Object.entries(files)) zip.file(entry, contents);
  const root = await mkdtemp(path.join(os.tmpdir(), "mscs-openxml-"));
  const target = path.join(root, name);
  await writeFile(target, await zip.generateAsync({ type: "nodebuffer" }));
  return target;
}

async function traversalArchive(): Promise<string> {
  const zip = new JSZip();
  zip.file("aa/xl/worksheets/evil.xml", "<worksheet/>");
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet xmlns="urn:x"><sheetData><row><c r="A1"><v>safe</v></c></row></sheetData></worksheet>`,
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const safePrefix = Buffer.from("aa/xl/worksheets/evil.xml");
  const unsafePrefix = Buffer.from("../xl/worksheets/evil.xml");
  let replacements = 0;
  for (let offset = bytes.indexOf(safePrefix); offset >= 0; offset = bytes.indexOf(safePrefix, offset + 1)) {
    unsafePrefix.copy(bytes, offset);
    replacements += 1;
  }
  expect(replacements).toBeGreaterThanOrEqual(2);
  const root = await mkdtemp(path.join(os.tmpdir(), "mscs-openxml-unsafe-"));
  const target = path.join(root, "traversal.xlsx");
  await writeFile(target, bytes);
  return target;
}

describe("bounded OpenXML extraction", () => {
  it("extracts slides in numeric order with one-based page numbers", async () => {
    const fixture = await archive(
      {
        "ppt/slides/slide2.xml": `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:t>Second slide</a:t></p:sld>`,
        "ppt/slides/slide1.xml": `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:t>First slide</a:t></p:sld>`,
      },
      "ordered.pptx",
    );

    const result = await extractOpenXmlDocument(fixture, "pptx", limits);

    expect(result.blocks).toEqual([
      expect.objectContaining({
        blockId: "pptx-p1-b1",
        pageNumber: 1,
        text: "First slide",
      }),
      expect.objectContaining({
        blockId: "pptx-p2-b1",
        pageNumber: 2,
        text: "Second slide",
      }),
    ]);
  });

  it("resolves shared strings without evaluating workbook formulas", async () => {
    const fixture = await archive(
      {
        "xl/sharedStrings.xml": `<sst xmlns="urn:x"><si><t>Shared value</t></si></sst>`,
        "xl/worksheets/sheet1.xml": `<worksheet xmlns="urn:x"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>2+2</f><v>4</v></c></row></sheetData></worksheet>`,
      },
      "workbook.xlsx",
    );

    const result = await extractOpenXmlDocument(fixture, "xlsx", limits);

    expect(result.blocks[0]).toMatchObject({
      blockId: "xlsx-sheet1-A1:B1",
      kind: "table",
      text: "Shared value\t4",
    });
    expect(result.text).not.toContain("2+2");
  });

  it("rejects ZIP traversal and uncompressed-size overflow before XML parsing", async () => {
    const traversal = await traversalArchive();
    const zipBombFixture = await archive(
      { "ppt/slides/slide1.xml": `<s>${"x".repeat(256)}</s>` },
      "large.pptx",
    );

    await expect(
      extractOpenXmlDocument(traversal, "xlsx", limits),
    ).rejects.toMatchObject({ code: "DOCUMENT_INVALID" });
    await expect(
      extractOpenXmlDocument(zipBombFixture, "pptx", {
        ...limits,
        maxUncompressedBytes: 32,
      }),
    ).rejects.toMatchObject({ code: "DOCUMENT_TOO_LARGE" });
  });
});

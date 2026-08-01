import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createSummaryProvider } from "../../src/ai/summary.js";
import { createMscsRuntime, type MscsRuntime } from "../../src/runtime/default.js";

const roots: string[] = [];
const runtimes: MscsRuntime[] = [];

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pdf(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, "\\$&");
  const bodies = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${escaped.length + 30} >>\nstream\nBT /F1 12 Tf 20 100 Td (${escaped}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  bodies.forEach((body, index) => {
    offsets.push(Buffer.byteLength(output));
    output += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\ntrailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}

function deterministicSummaryProvider() {
  return createSummaryProvider({
    model: "deterministic",
    client: {
      responses: {
        async create(body) {
          const evidenceId = JSON.stringify(body).match(/ev_[a-f0-9]{32}/)?.[0];
          if (!evidenceId) throw new Error("Expected evidence in summary request");
          return {
            output_text: JSON.stringify({
              abstract: "Evidence-backed document summary",
              abstractEvidence: [{ evidenceId }],
              sections: [],
              cards: [],
            }),
          };
        },
      },
    },
  });
}

async function fixture(extension: ".pdf" | ".png", contents: Buffer) {
  const root = mkdtempSync(path.join(tmpdir(), "mscs-e2e-document-"));
  roots.push(root);
  const cacheRoot = path.join(root, "cache");
  const vaultPath = path.join(root, "vault");
  mkdirSync(cacheRoot);
  mkdirSync(vaultPath);
  const sourcePath = path.join(root, `source${extension}`);
  writeFileSync(sourcePath, contents);
  writeFileSync(path.join(root, "mscs.config.yaml"), [
    `cacheRoot: ${JSON.stringify(cacheRoot)}`,
    "obsidian:",
    `  vaultPath: ${JSON.stringify(vaultPath)}`,
    "models:",
    "  transcription: { provider: openai, model: deterministic }",
    "  vision: { provider: openai, model: deterministic }",
    "  summary: { provider: openai, model: deterministic }",
    "connectors:",
    "  obsidian: { enabled: true }",
    "",
  ].join("\n"));
  const runtime = await createMscsRuntime({
    cwd: root,
    environment: {},
    dependencies: {
      summaryProvider: deterministicSummaryProvider(),
      documentOcrEngine: {
        async recognize() {
          throw new Error("OCR binary unavailable");
        },
      },
    },
  });
  runtimes.push(runtime);
  return { cacheRoot, vaultPath, sourcePath, runtime };
}

const request = {
  summaryInstructions: "Create a cited document summary",
  obsidian: { project: "Inbox", tags: ["document", "evidence"] },
  screenshots: { policy: "none" as const, maxCount: 0 },
};

describe("local document E2E", () => {
  it("publishes page-cited document evidence and removes the temporary source copy", async () => {
    const value = await fixture(".pdf", pdf("PAGE ONE DOCUMENT EVIDENCE"));
    const signal = new AbortController().signal;

    const job = await value.runtime.service.create("local", value.sourcePath, request, signal);
    await value.runtime.worker.runOnce(signal);

    expect(value.runtime.service.get(job.id)).toMatchObject({
      state: "completed",
      cleanupStatus: "done",
    });
    const sources = path.join(value.vaultPath, "_staging", "Inbox", "Sources");
    const note = readFileSync(path.join(sources, readdirSync(sources)[0]!), "utf8");
    expect(note).toMatch(/ev\\_[a-f0-9]{32}/);
    expect(note).toContain("pdf\\-p1\\-b1");
    expect(note).toContain("PAGE ONE DOCUMENT EVIDENCE");
    expect(existsSync(path.join(value.cacheRoot, job.id, "local-source.pdf"))).toBe(false);
    expect(existsSync(value.sourcePath)).toBe(true);
  });

  it("publishes an explicit degradation note for a scanned document without fabricating OCR text", async () => {
    const value = await fixture(".png", Buffer.from("not-real-image-content"));
    const signal = new AbortController().signal;

    const job = await value.runtime.service.create("local", value.sourcePath, request, signal);
    await value.runtime.worker.runOnce(signal);

    expect(value.runtime.service.get(job.id)).toMatchObject({ state: "completed", cleanupStatus: "done" });
    const sources = path.join(value.vaultPath, "_staging", "Inbox", "Sources");
    const note = readFileSync(path.join(sources, readdirSync(sources)[0]!), "utf8");
    expect(note).toContain("DOCUMENT\\_STRUCTURE\\_DEGRADED");
    expect(note).toContain("Image OCR was unavailable; other evidence remains usable");
    expect(note).not.toContain("Invented OCR text");
    expect(note).toMatch(/ev\\_[a-f0-9]{32}/);
    expect(existsSync(path.join(value.cacheRoot, job.id, "local-source.png"))).toBe(false);
  });
});

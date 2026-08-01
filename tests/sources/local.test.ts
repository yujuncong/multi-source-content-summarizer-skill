import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LocalFileConnector } from "../../src/sources/local/connector.js";

describe("LocalFileConnector", () => {
  it("enforces a bounded local-file policy before hashing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-local-limit-")); const source = path.join(root, "large.mp4"); writeFileSync(source, Buffer.alloc(32));
    const connector = new LocalFileConnector({ maxFileSizeBytes: 16 });
    await expect(connector.inspect({ source, signal: new AbortController().signal })).rejects.toMatchObject({ code: "LOCAL_FILE_TOO_LARGE" });
  });

  it("aborts streaming inspection without returning a partial identity", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-local-abort-")); const source = path.join(root, "lesson.mp4"); writeFileSync(source, Buffer.alloc(2 * 1024 * 1024));
    const controller = new AbortController(); controller.abort(new Error("stop"));
    await expect(new LocalFileConnector().inspect({ source, signal: controller.signal })).rejects.toMatchObject({ code: "LOCAL_ABORTED" });
  });

  it("inspects and copies an explicitly selected regular video into the private job directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-local-")); const source = path.join(root, "lesson.mp4"); const target = path.join(root, "job"); mkdirSync(target); writeFileSync(source, "video-bytes");
    const connector = new LocalFileConnector(); const signal = new AbortController().signal;

    const descriptor = await connector.inspect({ source, signal });
    const acquired = await connector.acquire({ source, signal }, target);

    expect(descriptor).toMatchObject({ kind: "local", title: "lesson.mp4", canProcess: true, media: "video", canonicalUrl: expect.stringMatching(/^https:\/\/local\.invalid\//) });
    expect(acquired.descriptor).toEqual(descriptor); expect(acquired.files).toHaveLength(1); expect(readFileSync(acquired.files[0]!, "utf8")).toBe("video-bytes");
  });

  it("rejects relative paths, symlinks, unsupported extensions, and existing output targets", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mscs-local-")); const real = path.join(root, "lesson.mp4"); const link = path.join(root, "linked.mp4"); const text = path.join(root, "note.exe"); const target = path.join(root, "job"); mkdirSync(target); writeFileSync(real, "video"); writeFileSync(text, "bad"); symlinkSync(real, link, "file"); const connector = new LocalFileConnector(); const signal = new AbortController().signal;

    await expect(connector.inspect({ source: "relative.mp4", signal })).rejects.toMatchObject({ code: "LOCAL_PATH_UNSAFE" });
    await expect(connector.inspect({ source: link, signal })).rejects.toMatchObject({ code: "LOCAL_PATH_UNSAFE" });
    await expect(connector.inspect({ source: text, signal })).rejects.toMatchObject({ code: "LOCAL_MEDIA_UNSUPPORTED" });
    writeFileSync(path.join(target, "local-source.mp4"), "owned");
    await expect(connector.acquire({ source: real, signal }, target)).rejects.toMatchObject({ code: "LOCAL_TARGET_EXISTS" });
    expect(existsSync(real)).toBe(true);
  });

  it.each([".pdf", ".docx", ".pptx", ".xlsx", ".png"])(
    "acquires local %s as a document artifact",
    async (extension) => {
      const root = mkdtempSync(path.join(tmpdir(), "mscs-local-doc-"));
      const source = path.join(root, `note${extension}`);
      const target = path.join(root, "job");
      mkdirSync(target);
      writeFileSync(source, "document-bytes");
      const extractStructured = vi.fn(async (_file: string, format: string) => ({
        format,
        text: format === "image" ? "" : "document text",
        blocks: [],
        degraded: [],
      }));
      const connector = new LocalFileConnector({
        extractStructuredDocument: extractStructured as never,
      });

      const acquired = await connector.acquire(
        { source, signal: new AbortController().signal },
        target,
      );

      expect(acquired.descriptor.media).toBe("text");
      expect(acquired.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "document",
            format: extension === ".png" ? "image" : extension.slice(1),
          }),
        ]),
      );
    },
  );
});

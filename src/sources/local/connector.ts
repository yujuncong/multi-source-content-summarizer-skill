import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import type {
  AcquiredSource,
  AdapterInput,
  DocumentFormat,
  SourceConnector,
  SourceDescriptor,
} from "../../domain/contracts.js";
import { AppError } from "../../domain/errors.js";
import {
  extractStructuredDocument,
  type DocumentLimits,
} from "../documents.js";

const mediaExtensions = new Set([
  ".mp4",
  ".mkv",
  ".webm",
  ".mov",
  ".m4v",
  ".mp3",
  ".wav",
  ".m4a",
  ".aac",
  ".flac",
]);
const documentFormats = new Map<string, DocumentFormat>([
  [".pdf", "pdf"],
  [".docx", "docx"],
  [".pptx", "pptx"],
  [".xlsx", "xlsx"],
  [".png", "image"],
  [".jpg", "image"],
  [".jpeg", "image"],
  [".tif", "image"],
  [".tiff", "image"],
  [".webp", "image"],
]);

interface LocalConnectorOptions {
  maxFileSizeBytes?: number;
  documentLimits?: DocumentLimits;
  extractStructuredDocument?: typeof extractStructuredDocument;
}

function failure(code: string, message: string): AppError {
  return new AppError({ code, retryable: false, publicMessage: message });
}

async function hash(file: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    throw failure("LOCAL_ABORTED", "Local-file processing was cancelled");
  }
  const digest = createHash("sha256");
  const stream = createReadStream(file, { highWaterMark: 1024 * 1024 });
  const abort = () =>
    stream.destroy(failure("LOCAL_ABORTED", "Local-file processing was cancelled"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of stream) {
      if (signal.aborted) {
        throw failure("LOCAL_ABORTED", "Local-file processing was cancelled");
      }
      digest.update(chunk as Buffer);
    }
  } catch (error) {
    if (signal.aborted) {
      throw failure("LOCAL_ABORTED", "Local-file processing was cancelled");
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    stream.destroy();
  }
  return digest.digest("hex");
}

export class LocalFileConnector implements SourceConnector {
  private readonly maxFileSizeBytes: number;

  constructor(private readonly options: LocalConnectorOptions = {}) {
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 50 * 1024 * 1024 * 1024;
  }

  async inspect(input: AdapterInput): Promise<SourceDescriptor> {
    return (await this.inspectBound(input)).descriptor;
  }

  private async inspectBound(input: AdapterInput): Promise<{
    descriptor: SourceDescriptor;
    identity: { dev: number; ino: number; size: number; mtimeMs: number };
  }> {
    if (input.signal.aborted) {
      throw failure("LOCAL_ABORTED", "Local-file processing was cancelled");
    }
    if (!path.isAbsolute(input.source) || input.source.includes("\0")) {
      throw failure("LOCAL_PATH_UNSAFE", "Local source must be an absolute regular file path");
    }
    const lexical = path.resolve(input.source);
    const stats = await lstat(lexical).catch(() => {
      throw failure("LOCAL_PATH_UNSAFE", "Local source must be an accessible regular file");
    });
    const resolved = await realpath(lexical);
    const same =
      process.platform === "win32"
        ? lexical.toLowerCase() === resolved.toLowerCase()
        : lexical === resolved;
    if (!same || stats.isSymbolicLink() || !stats.isFile()) {
      throw failure(
        "LOCAL_PATH_UNSAFE",
        "Local source must be a real regular file, not a symlink or junction",
      );
    }
    const extension = path.extname(lexical).toLowerCase();
    if (!mediaExtensions.has(extension) && !documentFormats.has(extension)) {
      throw failure("LOCAL_MEDIA_UNSUPPORTED", "Local source extension is unsupported");
    }
    if (stats.size > this.maxFileSizeBytes) {
      throw failure(
        "LOCAL_FILE_TOO_LARGE",
        "Local source exceeds the configured maximum file size",
      );
    }
    const sha256 = await hash(lexical, input.signal);
    const after = await lstat(lexical);
    if (
      after.dev !== stats.dev ||
      after.ino !== stats.ino ||
      after.size !== stats.size ||
      after.mtimeMs !== stats.mtimeMs
    ) {
      throw failure("LOCAL_PATH_UNSAFE", "Local source changed during inspection");
    }
    const audio = [".mp3", ".wav", ".m4a", ".aac", ".flac"].includes(extension);
    const document = documentFormats.has(extension);
    return {
      descriptor: {
        kind: "local",
        contentId: sha256,
        title: path.basename(lexical),
        canonicalUrl: `https://local.invalid/${sha256}`,
        canProcess: true,
        media: document ? "text" : audio ? "audio" : "video",
        version: { hash: sha256, sizeBytes: stats.size },
      },
      identity: {
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeMs: after.mtimeMs,
      },
    };
  }

  async acquire(input: AdapterInput, targetDir: string): Promise<AcquiredSource> {
    const bound = await this.inspectBound(input);
    const descriptor = bound.descriptor;
    const targetStats = await lstat(targetDir);
    const targetReal = await realpath(targetDir);
    const targetLexical = path.resolve(targetDir);
    if (
      !targetStats.isDirectory() ||
      targetStats.isSymbolicLink() ||
      targetReal !== targetLexical
    ) {
      throw failure("LOCAL_TARGET_UNSAFE", "Local job directory is unsafe");
    }
    const extension = path.extname(input.source).toLowerCase();
    const target = path.join(targetLexical, `local-source${extension}`);
    let copied = false;
    try {
      await copyFile(path.resolve(input.source), target, constants.COPYFILE_EXCL);
      copied = true;
      const sourceAfter = await lstat(path.resolve(input.source));
      if (
        sourceAfter.dev !== bound.identity.dev ||
        sourceAfter.ino !== bound.identity.ino ||
        sourceAfter.size !== bound.identity.size ||
        sourceAfter.mtimeMs !== bound.identity.mtimeMs ||
        (await hash(target, input.signal)) !== descriptor.version?.hash
      ) {
        throw failure(
          "LOCAL_COPY_INVALID",
          "Local source changed during acquisition or its copy failed verification",
        );
      }

      const format = documentFormats.get(extension);
      if (format) {
        const structure = await (
          this.options.extractStructuredDocument ?? extractStructuredDocument
        )(target, format, this.options.documentLimits);
        return {
          descriptor,
          files: [target],
          artifacts: [
            { kind: "document", path: target, format, provenance: "original", structure },
            ...(structure.text
              ? [
                  {
                    kind: "text" as const,
                    text: structure.text,
                    path: target,
                    provenance: "local" as const,
                  },
                ]
              : []),
          ],
          ...(structure.text ? { text: structure.text } : {}),
        };
      }

      return {
        descriptor,
        files: [target],
        artifacts: [
          {
            kind: "media",
            path: target,
            mediaType: descriptor.media === "audio" ? "audio" : "video",
            screenshotAuthorized: true,
          },
        ],
      };
    } catch (error) {
      if (!copied && (error as NodeJS.ErrnoException).code === "EEXIST") {
        throw failure("LOCAL_TARGET_EXISTS", "Local job target already exists");
      }
      if (copied) await unlink(target).catch(() => undefined);
      throw error;
    }
  }
}

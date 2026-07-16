#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DigestService } from "../jobs/service.js";
import { DigestScheduler } from "../notifications/scheduler.js";
import { trustedRuntimeModuleUrl } from "./runtime-module.js";

interface DigestRuntime { digest: DigestService }
interface Dependencies { load?: () => Promise<DigestRuntime>; output?: (line: string) => void; error?: (line: string) => void }
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export async function runDigestMain(args: readonly string[], dependencies: Dependencies = {}): Promise<number> {
  const output = dependencies.output ?? ((line: string) => process.stdout.write(`${line}\n`)); const error = dependencies.error ?? ((line: string) => process.stderr.write(`${line}\n`));
  const manual = args[0] === "preview" || args[0] === "send"; const retryTerminal = args[0] === "send" && args[2] === "--retry-terminal";
  if (!(["preview", "send", "schedule"].includes(args[0] ?? "")) || (manual && (!datePattern.test(args[1] ?? "") || (args[0] === "preview" ? args.length !== 2 : args.length !== (retryTerminal ? 3 : 2)))) || (args[0] === "schedule" && args.length !== 1)) { error("Usage: mscs-digest preview YYYY-MM-DD | send YYYY-MM-DD [--retry-terminal] | schedule"); return 1; }
  try {
    const runtime = dependencies.load ? await dependencies.load() : await loadRuntime(); const controller = new AbortController(); const stop = () => controller.abort(); process.once("SIGINT", stop); process.once("SIGTERM", stop);
    try {
      if (args[0] === "preview") { const result = await runtime.digest.preview(args[1]!, controller.signal); output(JSON.stringify({ digestId: result.digestId, date: result.date, itemCount: result.itemCount })); return 0; }
      if (args[0] === "send") { const result = retryTerminal ? await runtime.digest.send(args[1]!, controller.signal, { retryTerminal: true }) : await runtime.digest.send(args[1]!, controller.signal); output(JSON.stringify(result)); return 0; }
      const scheduler = new DigestScheduler({ send: (date, signal) => runtime.digest.send(date, signal) }); scheduler.start(); await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true })); scheduler.stop(); return 0;
    } finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
  } catch { error("Digest command failed. Check runtime and Feishu configuration."); return 1; }
}

async function loadRuntime(): Promise<DigestRuntime> { const module = await import(await trustedRuntimeModuleUrl(process.env.MSCS_RUNTIME_MODULE)) as { createMscsRuntime?: () => Promise<{ digest?: DigestService }> | { digest?: DigestService } }; if (typeof module.createMscsRuntime !== "function") throw new Error("Runtime factory is missing"); const runtime = await module.createMscsRuntime(); if (!runtime.digest) throw new Error("Digest service is missing"); return { digest: runtime.digest }; }

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) process.exitCode = await runDigestMain(process.argv.slice(2));

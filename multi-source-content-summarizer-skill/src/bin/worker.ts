#!/usr/bin/env node

import type { JobWorker } from "../jobs/worker.js";
import { trustedRuntimeModuleUrl } from "./runtime-module.js";

interface RuntimeModule { createMscsRuntime?: () => Promise<{ worker: JobWorker }> | { worker: JobWorker } }

export async function runWorkerMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const runtimeModule = await import(await trustedRuntimeModuleUrl(environment.MSCS_RUNTIME_MODULE)) as RuntimeModule;
  if (typeof runtimeModule.createMscsRuntime !== "function") throw new Error("Runtime module does not export createMscsRuntime");
  const runtime = await runtimeModule.createMscsRuntime(); if (!runtime?.worker) throw new Error("Runtime module did not provide a worker");
  const controller = new AbortController(); const stop = () => controller.abort(); process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try {
    while (!controller.signal.aborted) {
      const job = await runtime.worker.runOnce(controller.signal);
      if (!job) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1_000); timer.unref(); controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
    }
  } finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
}

try { await runWorkerMain(); }
catch { process.stderr.write("Worker failed. Check MSCS_RUNTIME_MODULE and configuration.\n"); process.exitCode = 1; }

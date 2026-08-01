#!/usr/bin/env node

import type { JobService } from "../jobs/service.js";
import type { CollectionService } from "../collections/service.js";
import { startContentMcpServer } from "../mcp/server.js";
import { trustedRuntimeModuleUrl } from "./runtime-module.js";

interface RuntimeModule { createMscsRuntime?: () => Promise<{ service: JobService; collections?: CollectionService }> | { service: JobService; collections?: CollectionService } }

export async function runMcpMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const runtimeModule = await import(await trustedRuntimeModuleUrl(environment.MSCS_RUNTIME_MODULE)) as RuntimeModule;
  if (typeof runtimeModule.createMscsRuntime !== "function") throw new Error("Runtime module does not export createMscsRuntime");
  const runtime = await runtimeModule.createMscsRuntime();
  if (!runtime?.service) throw new Error("Runtime module did not provide a job service");
  await startContentMcpServer(runtime.service, undefined, runtime.collections);
}

try { await runMcpMain(); }
catch { process.stderr.write("MCP server failed to start. Check MSCS_RUNTIME_MODULE and configuration.\n"); process.exitCode = 1; }

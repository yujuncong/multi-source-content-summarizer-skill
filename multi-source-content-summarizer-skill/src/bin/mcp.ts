#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";

import type { JobService } from "../jobs/service.js";
import { startContentMcpServer } from "../mcp/server.js";

interface RuntimeModule { createMscsRuntime?: () => Promise<{ service: JobService }> | { service: JobService } }

export async function runMcpMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const modulePath = environment.MSCS_RUNTIME_MODULE;
  if (!modulePath) throw new Error("MSCS_RUNTIME_MODULE is required");
  const runtimeModule = await import(pathToFileURL(path.resolve(modulePath)).href) as RuntimeModule;
  if (typeof runtimeModule.createMscsRuntime !== "function") throw new Error("Runtime module does not export createMscsRuntime");
  const runtime = await runtimeModule.createMscsRuntime();
  if (!runtime?.service) throw new Error("Runtime module did not provide a job service");
  await startContentMcpServer(runtime.service);
}

try { await runMcpMain(); }
catch { process.stderr.write("MCP server failed to start. Check MSCS_RUNTIME_MODULE and configuration.\n"); process.exitCode = 1; }

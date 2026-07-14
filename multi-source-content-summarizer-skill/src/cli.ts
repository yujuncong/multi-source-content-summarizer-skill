#!/usr/bin/env node

import { runCli } from "./cli-runtime.js";

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch {
  console.error("Unexpected CLI failure.");
  process.exitCode = 1;
}

#!/usr/bin/env node

import { runCli } from "./cli-runtime.js";

process.exitCode = runCli(process.argv.slice(2));

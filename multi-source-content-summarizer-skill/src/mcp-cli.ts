#!/usr/bin/env node

import { runMcpCli } from "./cli-runtime.js";

process.exitCode = runMcpCli(process.argv.slice(2));

import { buildInfo } from "./index.js";

export interface CliIo {
  writeOutput(message: string): void;
  writeError(message: string): void;
}

const defaultIo: CliIo = {
  writeOutput: (message) => console.log(message),
  writeError: (message) => console.error(message),
};

const commands = new Set(["setup", "doctor", "mcp", "worker", "digest"]);
const usage = "Usage: mscs <command>\nCommands: setup, doctor, mcp, worker, digest";

export function runCli(args: readonly string[], io: CliIo = defaultIo): number {
  const [command, ...extraArgs] = args;

  if (command === "--version" || command === "-v") {
    io.writeOutput(buildInfo().version);
    return 0;
  }

  if (command === "--help" || command === "-h") {
    io.writeOutput(usage);
    return 0;
  }

  if (!command) {
    io.writeError(`Missing command.\n${usage}`);
    return 1;
  }

  if (!commands.has(command)) {
    io.writeError(`Unknown command "${command}".\n${usage}`);
    return 1;
  }

  if (extraArgs.length > 0) {
    io.writeError(`Command "${command}" does not accept arguments in this scaffold.`);
    return 1;
  }

  io.writeOutput(`${command} command scaffold is ready.`);
  return 0;
}

export function runMcpCli(args: readonly string[], io: CliIo = defaultIo): number {
  if (args.length > 0) {
    io.writeError("Usage: mscs-mcp");
    return 1;
  }

  io.writeError("MCP transport is not implemented or configured.");
  return 1;
}

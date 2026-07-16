import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function trustedRuntimeModuleUrl(value: string | undefined): Promise<string> {
  if (!value) return new URL("../runtime/default.js", import.meta.url).href;
  if (!path.isAbsolute(value)) throw new Error("A trusted absolute runtime module path is required");
  const lexical = path.resolve(value); const stats = await lstat(lexical); const resolved = await realpath(lexical);
  const same = process.platform === "win32" ? lexical.toLowerCase() === resolved.toLowerCase() : lexical === resolved;
  if (!stats.isFile() || stats.isSymbolicLink() || !same || !/\.(?:cjs|mjs|js)$/.test(lexical)) throw new Error("Runtime module must be a real local JavaScript file");
  return pathToFileURL(resolved).href;
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { JobService } from "../jobs/service.js";
import { registerContentTools } from "./tools.js";

export function createContentMcpServer(service: JobService): McpServer {
  const server = new McpServer({ name: "multi-source-content-summarizer", version: "0.1.0" });
  registerContentTools(server, service); return server;
}

export async function startContentMcpServer(service: JobService, transport: Transport = new StdioServerTransport()): Promise<McpServer> {
  const server = createContentMcpServer(service); await server.connect(transport); return server;
}

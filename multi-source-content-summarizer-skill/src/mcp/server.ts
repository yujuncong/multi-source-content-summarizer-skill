import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { JobService } from "../jobs/service.js";
import type { CollectionService } from "../collections/service.js";
import { registerContentTools } from "./tools.js";

export function createContentMcpServer(service: JobService, collections?: CollectionService): McpServer {
  const server = new McpServer({ name: "multi-source-content-summarizer", version: "0.1.0" });
  registerContentTools(server, service, collections); return server;
}

export async function startContentMcpServer(service: JobService, transport: Transport = new StdioServerTransport(), collections?: CollectionService): Promise<McpServer> {
  const server = createContentMcpServer(service, collections); await server.connect(transport); return server;
}

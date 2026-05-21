#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAllTools } from "./tools.js";

async function main(): Promise<void> {
  const server = new McpServer({
    name: "gopigeon",
    version: "0.1.0",
  });

  registerAllTools(server);

  // Graceful shutdown — stdio transport closes on SIGINT/SIGTERM
  const shutdown = () => {
    console.error("[gopigeon-mcp] shutting down");
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[gopigeon-mcp] connected via stdio");
}

// CRITICAL: all logging goes to stderr. Never console.log — it corrupts JSON-RPC on stdout.
main().catch((err) => {
  console.error("[gopigeon-mcp] fatal:", err);
  process.exit(1);
});

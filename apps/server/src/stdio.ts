import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createContainer } from "./app/container.js";
import { loadConfig, loadLocalEnvironment } from "./config.js";
import { createLogger } from "./logger.js";
import { createMcpServer } from "./mcp/server.js";

async function main() {
  loadLocalEnvironment();
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL, "stderr");
  const container = await createContainer(config, logger);
  const mcpServer = createMcpServer(container.searchService);
  const transport = new StdioServerTransport();
  mcpServer.server.onclose = () => container.proxyPool.stop();
  process.stdin.once("end", () => container.proxyPool.stop());
  process.once("exit", () => container.proxyPool.stop());
  await mcpServer.connect(transport);
  logger.info("SearchHub MCP stdio transport connected");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

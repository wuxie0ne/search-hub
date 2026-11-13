import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "pnpm",
  args: ["--filter", "@searchhub/server", "start:stdio"],
  cwd: process.cwd(),
  stderr: "pipe"
});
const client = new Client({ name: "searchhub-stdio-smoke", version: "1.0.0" });
try {
  await client.connect(transport);
  const tools = await client.listTools();
  const capabilities = await client.callTool({ name: "get_search_capabilities", arguments: {} });
  if (capabilities.isError) throw new Error("get_search_capabilities returned an MCP tool error");
  console.log(JSON.stringify({ transport: "stdio", tools: tools.tools.length }));
} finally {
  await client.close();
}

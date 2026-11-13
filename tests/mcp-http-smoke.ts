import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const token = process.env.MCP_TOKEN;
if (!token) throw new Error("MCP_TOKEN is required");
const url = new URL(process.env.MCP_URL ?? "http://localhost:8080/mcp");
const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: { Authorization: `Bearer ${token}` } }
});
const client = new Client({ name: "searchhub-smoke-test", version: "1.0.0" });
try {
  await client.connect(transport);
  const [tools, prompts, resources] = await Promise.all([
    client.listTools(),
    client.listPrompts(),
    client.listResources()
  ]);
  const capabilities = await client.callTool({ name: "get_search_capabilities", arguments: {} });
  if (capabilities.isError) throw new Error("get_search_capabilities returned an MCP tool error");
  console.log(
    JSON.stringify({
      tools: tools.tools.length,
      prompts: prompts.prompts.length,
      resources: resources.resources.length,
      session: Boolean(transport.sessionId)
    })
  );
} finally {
  await client.close();
}

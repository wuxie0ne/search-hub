import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it, expect } from "vitest";
import { createMcpServer } from "../mcp/server.js";
import type { SearchService } from "../app/search-service.js";
const basic = ["search_web", "fetch_url"];
const standard = [...basic, "search_many", "fetch_many", "get_search_content"];
const profiles = {
  minimal: basic,
  standard,
  full: [...standard, "get_capabilities", "get_provider_status"]
};
for (const [toolProfile, expected] of Object.entries(profiles)) {
  it("advertises only the " + toolProfile + " tool set", async () => {
    const server = createMcpServer({ toolProfile } as SearchService);
    const client = new Client({ name: "profile", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(
        [...expected].sort()
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
}

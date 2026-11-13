import { beforeAll, afterAll, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { SearchHubApplication } from "./contracts.js";
import { createMcpServer } from "./server.js";

const application: SearchHubApplication = {
  async search() {
    return { results: [], providersUsed: [], deduplicatedCount: 0, latencyMs: 1, cacheHit: false };
  },
  async fetch(url, maxCharacters) {
    return {
      url,
      content: "A".repeat(Math.min(10, maxCharacters)),
      provider: "fixture",
      fetchedAt: "2026-01-01T00:00:00Z",
      truncated: false
    };
  },
  async capabilities() {
    return { providers: [], capabilities: ["web_search"], languages: ["en"], regions: ["us"] };
  },
  async providerStatus() {
    return [];
  }
};

describe("MCP server", () => {
  let client: Client;
  let server: McpServer;
  beforeAll(async () => {
    server = createMcpServer(application);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "contract-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });
  afterAll(async () => {
    await client.close();
    await server.close();
  });

  it("initializes and exposes the stable tools, prompts, and resources", async () => {
    const [tools, prompts, resources] = await Promise.all([
      client.listTools(),
      client.listPrompts(),
      client.listResources()
    ]);
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "search_web",
        "search_many",
        "fetch_url",
        "fetch_many",
        "get_search_capabilities",
        "get_provider_status"
      ])
    );
    expect(prompts.prompts).toHaveLength(6);
    expect(resources.resources.map((resource) => resource.uri)).toEqual(
      expect.arrayContaining(["searchhub://capabilities", "searchhub://search-policy"])
    );
  });

  it("calls a unified tool through the MCP SDK", async () => {
    const response = await client.callTool({ name: "get_search_capabilities", arguments: {} });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ capabilities: ["web_search"] });
  });

  it("reads Agent guidelines and constructs a prompt", async () => {
    const resource = await client.readResource({ uri: "searchhub://agent-guidelines" });
    expect(resource.contents[0]).toMatchObject({ mimeType: "text/plain" });
    const prompt = await client.getPrompt({
      name: "quick_lookup",
      arguments: { topic: "test topic" }
    });
    expect(prompt.messages[0]?.content).toMatchObject({ type: "text" });
  });
});

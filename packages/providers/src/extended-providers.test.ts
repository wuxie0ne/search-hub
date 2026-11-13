import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { ProviderSearchInputSchema, type ProviderContext } from "@searchhub/provider-contract";

import { createProviderRegistry } from "./index.js";
import type { RemoteMcpSearchOptions } from "./remote-mcp.js";

const extendedIds = [
  "anysearch",
  "kagi",
  "keenable",
  "linkup",
  "moonshot",
  "moonshot-cn",
  "ollama",
  "perplexity",
  "querit",
  "serpapi",
  "stepfun",
  "firecrawl",
  "you",
  "brave",
  "zai",
  "zai-coding",
  "zhipu-coding",
  "tinyfish"
] as const;

function context(withCredential = true): ProviderContext {
  return {
    ...(withCredential ? { credential: "fake-key" } : {}),
    timeoutMs: 2_000,
    signal: new AbortController().signal,
    requestId: "extended-test"
  };
}

describe("remaining provider adapters", () => {
  it.each(["exa", "parallel"])("%s supports keyless remote MCP search", async (providerId) => {
    const calls: RemoteMcpSearchOptions[] = [];
    const registry = createProviderRegistry({
      remoteMcpCaller: async (options) => {
        calls.push(options);
        return {
          results: [
            { title: providerId, url: `https://example.com/${providerId}`, snippet: "snippet" }
          ]
        };
      }
    });
    const adapter = registry.requireAdapter(providerId);
    const response = await adapter.search(
      ProviderSearchInputSchema.parse({
        query: "keyless",
        maxResults: 3,
        includeDomains: [],
        excludeDomains: []
      }),
      context(false)
    );
    expect(response.results).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it.each(extendedIds)("%s maps a mock response into unified results", async (providerId) => {
    const fixtures = JSON.parse(
      await readFile(resolve("tests/fixtures/provider/extended-responses.json"), "utf8")
    ) as Record<string, unknown>;
    const calls: RemoteMcpSearchOptions[] = [];
    const fetcher = (async () =>
      new Response(JSON.stringify(fixtures[providerId]), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })) as typeof fetch;
    const registry = createProviderRegistry({
      fetcher,
      remoteMcpCaller: async (options) => {
        calls.push(options);
        return fixtures[providerId] as Record<string, unknown>;
      }
    });
    const adapter = registry.requireAdapter(providerId);
    const response = await adapter.search(
      ProviderSearchInputSchema.parse({
        query: "provider fixture query",
        maxResults: 5,
        includeDomains: [],
        excludeDomains: []
      }),
      context(providerId !== "tinyfish")
    );
    expect(response.results.length).toBeGreaterThan(0);
    expect(response.results[0]?.url).toMatch(/^https:\/\//);
    if (["zai-coding", "zhipu-coding", "tinyfish"].includes(providerId))
      expect(calls).toHaveLength(1);
  });

  it("registers every catalog provider with an adapter", () => {
    const registry = createProviderRegistry();
    expect(registry.listAdapters()).toHaveLength(26);
    expect(
      registry.listMetadata().every((provider) => provider.implementationStatus === "simulated")
    ).toBe(true);
  });
});

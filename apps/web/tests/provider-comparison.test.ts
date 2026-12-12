import { describe, expect, it } from "vitest";
import {
  COMPARE_ENDPOINT,
  MAX_COMPARE_PROVIDERS,
  compareProviders,
  type RequestImpl
} from "../src/lib/provider-comparison";
import type { ProviderSummary, SearchOutput } from "../src/lib/search";

function provider(id: string, name: string): ProviderSummary {
  return { id, name, enabled: true, credentialMode: "required", capabilities: [] };
}

const providers = [provider("exa", "Exa"), provider("tavily", "Tavily")];

function output(overrides: Partial<SearchOutput> = {}): SearchOutput {
  return {
    requestId: "req-1",
    status: "success",
    results: [
      {
        title: "Vue SSR guide",
        url: "https://docs.example.com/guide",
        snippet: "Server side rendering with Vue",
        providers: ["exa"]
      },
      {
        title: "Vue SSR notes",
        url: "https://docs.example.com/notes",
        snippet: "Hydration details",
        providers: ["exa"]
      },
      {
        title: "Other source",
        url: "https://blog.other.dev/vue",
        snippet: "Community writeup",
        providers: ["exa"]
      }
    ],
    providersUsed: ["exa"],
    deduplicatedCount: 0,
    cacheHit: false,
    latencyMs: 42,
    attempts: [],
    ...overrides
  };
}

describe("compareProviders", () => {
  it("runs one single-provider playground call per channel", async () => {
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const requestImpl: RequestImpl = async (path, init) => {
      calls.push({
        path,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>
      });
      return output();
    };
    let tick = 0;
    const now = () => {
      tick += 10;
      return tick;
    };

    const entries = await compareProviders({
      query: "  vue ssr  ",
      providers: [provider("exa", "Exa")],
      maxResults: 7,
      requestImpl,
      now
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(COMPARE_ENDPOINT);
    expect(calls[0]?.body).toMatchObject({
      query: "vue ssr",
      strategy: "single",
      maxResults: 7,
      providers: ["exa"]
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "exa",
      label: "Exa",
      ok: true,
      latencyMs: 10,
      serverLatencyMs: 42,
      resultCount: 3,
      distinctDomains: 2
    });
    expect(entries[0]?.estimatedTokens).toBeGreaterThan(0);
  });

  it(`caps the comparison at ${MAX_COMPARE_PROVIDERS} channels`, async () => {
    const requestImpl: RequestImpl = async () => output();

    const many = ["exa", "tavily", "brave", "serper", "bocha", "metaso"].map((id) =>
      provider(id, id)
    );
    const entries = await compareProviders({
      query: "vue",
      providers: many,
      maxResults: 5,
      requestImpl
    });

    expect(entries).toHaveLength(MAX_COMPARE_PROVIDERS);
    expect(entries.map((entry) => entry.provider)).toEqual(["exa", "tavily", "brave", "serper"]);
  });

  it("isolates a failing channel while keeping successful ones", async () => {
    const requestImpl: RequestImpl = async (path, init) => {
      const body = JSON.parse(String(init?.body)) as { providers: string[] };
      if (body.providers[0] === "tavily") throw new Error("upstream unavailable");
      return output();
    };

    const entries = await compareProviders({
      query: "vue",
      providers,
      maxResults: 5,
      requestImpl
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ provider: "exa", ok: true, errorMessage: null });
    expect(entries[1]).toMatchObject({
      provider: "tavily",
      ok: false,
      resultCount: 0,
      distinctDomains: 0,
      estimatedTokens: 0,
      errorMessage: "upstream unavailable"
    });
  });

  it("returns early for an empty query or selection", async () => {
    let called = 0;
    const requestImpl: RequestImpl = async () => {
      called += 1;
      return output();
    };

    await expect(
      compareProviders({ query: "   ", providers, maxResults: 5, requestImpl })
    ).resolves.toEqual([]);
    await expect(
      compareProviders({ query: "vue", providers: [], maxResults: 5, requestImpl })
    ).resolves.toEqual([]);
    expect(called).toBe(0);
  });

  it("clamps maxResults to the playground bounds", async () => {
    const bodies: Record<string, unknown>[] = [];
    const requestImpl: RequestImpl = async (_path, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return output();
    };

    await compareProviders({
      query: "vue",
      providers: [providers[0]!],
      maxResults: 500,
      requestImpl
    });
    await compareProviders({
      query: "vue",
      providers: [providers[0]!],
      maxResults: 0,
      requestImpl
    });

    expect(bodies[0]?.maxResults).toBe(50);
    expect(bodies[1]?.maxResults).toBe(1);
  });
});

import type { ProxyEndpoint } from "../proxy/feed.js";
import { mcpProxyFetch } from "../proxy/mcp-fetch.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProviderError } from "../core/types.js";
import { asArray, asRecord, resolveEndpoint } from "./base.js";

export async function callRemoteMcpTool(options: {
  proxy?: ProxyEndpoint;
  endpoint: string;
  toolName: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<{ structured: Record<string, unknown> | null; text: string }> {
  const url = resolveEndpoint(undefined, options.endpoint);
  const client = new Client({ name: "searchhub", version: "0.2.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(url),
    options.proxy
      ? {
          fetch: mcpProxyFetch(options.proxy, new URL(url).origin, options.signal)
        }
      : {}
  );
  try {
    await client.connect(transport, { signal: options.signal });
    const res = await client.callTool(
      { name: options.toolName, arguments: options.args },
      undefined,
      { signal: options.signal }
    );
    if (res.isError)
      throw new ProviderError({
        code: "upstream_unavailable",
        message: "Remote MCP tool returned an error",
        retryable: true,
        affectsCredential: false
      });
    const structured = asRecord((res as { structuredContent?: unknown }).structuredContent);
    const text = asArray((res as { content?: unknown }).content)
      .map((c) => asRecord(c))
      .filter((c): c is Record<string, unknown> =>
        Boolean(c && c.type === "text" && typeof c.text === "string")
      )
      .map((c) => c.text as string)
      .join("\n");
    return { structured, text };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError({
      code: "upstream_unavailable",
      message: error instanceof Error ? error.message : "Remote MCP call failed",
      retryable: true,
      affectsCredential: false
    });
  } finally {
    await transport.close().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

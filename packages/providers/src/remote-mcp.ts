import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { ProviderError } from "@searchhub/provider-contract";
import { publicFetch, validateFetchUrl } from "@searchhub/shared";

export interface RemoteMcpSearchOptions {
  readonly endpoint: string;
  readonly toolNames: readonly string[];
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly allowTextResult?: boolean;
}

export type RemoteMcpCaller = (options: RemoteMcpSearchOptions) => Promise<Record<string, unknown>>;

function extractPayload(result: unknown, allowTextResult = false): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new ProviderError({
      code: "invalid_response",
      message: "Remote MCP returned an invalid tool result",
      retryable: false,
      affectsCredential: false
    });
  }
  const record = result as Record<string, unknown>;
  if (
    record.structuredContent &&
    typeof record.structuredContent === "object" &&
    !Array.isArray(record.structuredContent)
  ) {
    return record.structuredContent as Record<string, unknown>;
  }
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "text" &&
        "text" in item &&
        typeof item.text === "string"
      ) {
        try {
          const parsed = JSON.parse(item.text) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            return parsed as Record<string, unknown>;
        } catch {
          if (allowTextResult) return { text: item.text };
          throw new ProviderError({
            code: "invalid_response",
            message: "Remote MCP returned non-JSON search text",
            retryable: false,
            affectsCredential: false
          });
        }
      }
    }
  }
  throw new ProviderError({
    code: "invalid_response",
    message: "Remote MCP did not return a structured object",
    retryable: false,
    affectsCredential: false
  });
}

export async function callRemoteMcpSearch(
  options: RemoteMcpSearchOptions
): Promise<Record<string, unknown>> {
  const endpoint = validateFetchUrl(options.endpoint);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: options.headers ?? {} },
    fetch: publicFetch
  });
  const client = new Client({ name: "searchhub-provider", version: "0.1.0" });
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, timeoutSignal]);
  try {
    await client.connect(transport, { timeout: options.timeoutMs, signal });
    const tools = await client.listTools(undefined, { timeout: options.timeoutMs, signal });
    const tool = tools.tools.find((candidate) => options.toolNames.includes(candidate.name));
    if (!tool) {
      throw new ProviderError({
        code: "configuration",
        message: `Remote MCP endpoint does not expose a supported tool (${options.toolNames.join(", ")})`,
        retryable: false,
        affectsCredential: false
      });
    }
    const response = await client.callTool(
      { name: tool.name, arguments: options.arguments },
      undefined,
      { timeout: options.timeoutMs, signal }
    );
    if (response.isError) {
      throw new ProviderError({
        code: "upstream_unavailable",
        message: "Remote MCP search tool returned an error",
        retryable: true,
        affectsCredential: false
      });
    }
    return extractPayload(response, options.allowTextResult ?? false);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (options.signal.aborted)
      throw new ProviderError(
        {
          code: "aborted",
          message: "Remote MCP request was cancelled",
          retryable: false,
          affectsCredential: false
        },
        { cause: error }
      );
    if (timeoutSignal.aborted)
      throw new ProviderError(
        {
          code: "timeout",
          message: "Remote MCP request timed out",
          retryable: true,
          affectsCredential: false
        },
        { cause: error }
      );
    throw new ProviderError(
      {
        code: "network",
        message: "Remote MCP request failed",
        retryable: true,
        affectsCredential: false
      },
      { cause: error }
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function rowsFromMcpPayload(payload: Record<string, unknown>): readonly unknown[] {
  const candidates = [
    payload.results,
    payload.search_result,
    (payload.data as Record<string, unknown> | undefined)?.results,
    (payload.data as Record<string, unknown> | undefined)?.search_result
  ];
  const rows = candidates.find(Array.isArray);
  return Array.isArray(rows) ? rows : [];
}

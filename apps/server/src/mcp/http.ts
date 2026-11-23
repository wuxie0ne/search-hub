import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { SearchService } from "../app/search-service.js";
import type { TokenPrincipal } from "../http/middleware.js";
import { createMcpServer } from "./server.js";

interface SessionEntry {
  readonly tokenId: string;
  readonly transport: StreamableHTTPServerTransport;
  readonly close: () => Promise<void>;
}

export class McpHttpManager {
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #searchService: SearchService;

  constructor(searchService: SearchService) {
    this.#searchService = searchService;
  }

  async handle(
    req: IncomingMessage & { auth?: { token: string; clientId: string; scopes: string[]; extra: Record<string, unknown> } },
    res: ServerResponse,
    principal: TokenPrincipal,
    parsedBody: unknown
  ): Promise<void> {
    req.auth = {
      token: principal.id,
      clientId: principal.id,
      scopes: [...principal.scopes],
      extra: {
        tokenId: principal.id,
        allowedProviders: [...principal.allowedProviders]
      }
    };

    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string" && this.#sessions.has(sessionId)) {
      const entry = this.#sessions.get(sessionId)!;
      if (entry.tokenId !== principal.id) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { code: "forbidden", message: "MCP session belongs to another token" } }));
        return;
      }
      await entry.transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (req.method === "POST" && isInitializeRequest(parsedBody)) {
      const server = createMcpServer(this.#searchService);
      let transport: StreamableHTTPServerTransport;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          this.#sessions.set(sid, {
            tokenId: principal.id,
            transport,
            close: async () => {
              await transport.close();
              await server.close();
            }
          });
        }
      });
      transport.onclose = () => {
        if (transport.sessionId) this.#sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        error: { code: "invalid_mcp_session", message: "Missing or unknown Mcp-Session-Id" }
      })
    );
  }

  async closeAll(): Promise<void> {
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(entries.map((e) => e.close().catch(() => undefined)));
  }
}

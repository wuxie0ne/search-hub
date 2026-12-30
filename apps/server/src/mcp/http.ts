import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { SearchService } from "../app/search-service.js";
import type { TokenPrincipal } from "../http/middleware.js";
import { createMcpServer, type McpQuotaEnforcer } from "./server.js";

const SESSION_IDLE_TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 200;

interface SessionEntry {
  readonly tokenId: string;
  readonly transport: StreamableHTTPServerTransport;
  readonly close: () => Promise<void>;
  lastActivityAt: number;
}

export class McpHttpManager {
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #searchService: SearchService;
  readonly #enforceQuota?: McpQuotaEnforcer;

  constructor(searchService: SearchService, enforceQuota?: McpQuotaEnforcer) {
    this.#searchService = searchService;
    if (enforceQuota) this.#enforceQuota = enforceQuota;
  }

  async #pruneExpiredSessions(now = Date.now()): Promise<void> {
    const expired: SessionEntry[] = [];
    for (const [sid, entry] of this.#sessions) {
      if (now - entry.lastActivityAt > SESSION_IDLE_TTL_MS) {
        this.#sessions.delete(sid);
        expired.push(entry);
      }
    }
    if (expired.length > 0) {
      await Promise.all(expired.map((e) => e.close().catch(() => undefined)));
    }
  }

  async handle(
    req: IncomingMessage & {
      auth?: { token: string; clientId: string; scopes: string[]; extra: Record<string, unknown> };
    },
    res: ServerResponse,
    principal: TokenPrincipal,
    parsedBody: unknown
  ): Promise<void> {
    await this.#pruneExpiredSessions();

    req.auth = {
      token: principal.id,
      clientId: principal.id,
      scopes: [...principal.scopes],
      extra: {
        tokenId: principal.id,
        allowedProviders: [...principal.allowedProviders],
        principal
      }
    };

    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string" && this.#sessions.has(sessionId)) {
      const entry = this.#sessions.get(sessionId)!;
      if (entry.tokenId !== principal.id) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: { code: "forbidden", message: "MCP session belongs to another token" }
          })
        );
        return;
      }
      entry.lastActivityAt = Date.now();
      await entry.transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (!sessionId && req.method === "POST" && isInitializeRequest(parsedBody)) {
      if (this.#sessions.size >= MAX_SESSIONS) {
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "mcp_session_limit",
              message: "Too many active MCP sessions; retry later"
            }
          })
        );
        return;
      }
      const server = createMcpServer(this.#searchService, this.#enforceQuota);
      let transport: StreamableHTTPServerTransport;
      let closed = false;
      const closeSession = async () => {
        if (closed) return;
        closed = true;
        if (transport.sessionId) this.#sessions.delete(transport.sessionId);
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      };
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          this.#sessions.set(sid, {
            tokenId: principal.id,
            transport,
            close: closeSession,
            lastActivityAt: Date.now()
          });
        }
      });
      transport.onclose = () => {
        void closeSession();
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    // A stale ID signals the client to reinitialize without that ID.
    res.statusCode = sessionId ? 404 : 400;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        error: {
          code: "invalid_mcp_session",
          message: sessionId ? "Unknown or expired Mcp-Session-Id" : "Missing Mcp-Session-Id"
        }
      })
    );
  }

  async closeAll(): Promise<void> {
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(entries.map((e) => e.close().catch(() => undefined)));
  }
}

import { randomUUID } from "node:crypto";

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { SearchHubApplication } from "./contracts.js";
import { createMcpServer } from "./server.js";

interface Session {
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly clientId: string;
  lastSeenAt: number;
}

export interface HttpMcpOptions {
  readonly allowedOrigins: readonly string[];
  readonly allowedHosts?: readonly string[];
  readonly maxBodyBytes?: number;
  readonly sessionIdleTimeoutMs?: number;
}

const MAX_SESSIONS = 500;

export class HttpMcpSessionManager {
  readonly #application: SearchHubApplication;
  readonly #options: HttpMcpOptions;
  readonly #sessions = new Map<string, Session>();

  constructor(application: SearchHubApplication, options: HttpMcpOptions) {
    this.#application = application;
    this.#options = options;
  }

  async handle(request: Request, authInfo: AuthInfo): Promise<Response> {
    const now = Date.now();
    const idleTimeout = this.#options.sessionIdleTimeoutMs ?? 30 * 60 * 1000;
    for (const [sessionId, session] of this.#sessions) {
      if (now - session.lastSeenAt > idleTimeout) {
        this.#sessions.delete(sessionId);
        await session.server.close().catch(() => undefined);
      }
    }
    const sessionId = request.headers.get("mcp-session-id");
    const existing = sessionId ? this.#sessions.get(sessionId) : undefined;
    if (existing) {
      if (existing.clientId !== authInfo.clientId)
        return Response.json({ error: "MCP session belongs to another token" }, { status: 403 });
      existing.lastSeenAt = now;
      return existing.transport.handleRequest(request, { authInfo });
    }
    if (request.method !== "POST") {
      return Response.json({ error: "Missing or unknown MCP session" }, { status: 400 });
    }

    const server = createMcpServer(this.#application);
    if (this.#sessions.size >= MAX_SESSIONS) {
      return Response.json({ error: "MCP session capacity reached" }, { status: 503 });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: false,
      allowedOrigins: [...this.#options.allowedOrigins],
      ...(this.#options.allowedHosts ? { allowedHosts: [...this.#options.allowedHosts] } : {}),
      enableDnsRebindingProtection: true,
      maxRequestBodySize: this.#options.maxBodyBytes ?? 1024 * 1024,
      onsessioninitialized: (newSessionId) => {
        this.#sessions.set(newSessionId, {
          server,
          transport,
          clientId: authInfo.clientId,
          lastSeenAt: Date.now()
        });
      },
      onsessionclosed: (closedSessionId) => {
        this.#sessions.delete(closedSessionId);
      }
    });
    transport.onclose = () => {
      const activeId = transport.sessionId;
      if (activeId) this.#sessions.delete(activeId);
    };
    await server.connect(transport);
    return transport.handleRequest(request, { authInfo });
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.#sessions.values()].map(({ server }) => server.close()));
    this.#sessions.clear();
  }
}

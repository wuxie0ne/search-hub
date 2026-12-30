import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestPublicHttp } from "../security/public-http.js";
import { mcpProxyFetch } from "../proxy/mcp-fetch.js";
import { checkPublicProxy } from "../proxy/admission.js";

const { lookup, http, https, tls } = vi.hoisted(() => ({
  lookup: vi.fn(),
  http: vi.fn(),
  https: vi.fn(),
  tls: vi.fn()
}));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:http", () => ({ request: http }));
vi.mock("node:https", () => ({ request: https }));
vi.mock("node:tls", () => ({ connect: tls }));

const proxy = { address: "1.1.1.1", port: 8080 };
const origin = "https://search.example.org";
const socket = { destroy: vi.fn() };
const response = (statusCode: number, headers: Record<string, string>, content: string) =>
  Object.assign(Readable.from([Buffer.from(content)], { objectMode: false }), {
    statusCode,
    headers
  });
function relay(status: number) {
  http.mockImplementation(() => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end: () => req.emit("connect", { statusCode: status }, socket, Buffer.alloc(0))
    });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  lookup.mockResolvedValue([
    { address: "127.0.0.1", family: 4 },
    { address: "8.8.8.8", family: 4 }
  ]);
  relay(200);
});

describe("anonymous CONNECT transport", () => {
  it("requires a verified CONNECT path and the exact HTTPS connectivity response", async () => {
    const signal = AbortSignal.timeout(5000);
    const probe = (status: number, body: string, headers: Record<string, string> = {}) => {
      https.mockImplementationOnce((url, options, respond) =>
        Object.assign(new EventEmitter(), {
          end() {
            respond(response(status, headers, body));
          }
        })
      );
      return checkPublicProxy(proxy, signal);
    };
    await expect(probe(200, "success\n")).resolves.toBe(true);
    expect(http.mock.calls[0]?.[0]).toMatchObject({ method: "CONNECT", host: proxy.address });
    expect(https.mock.calls[0]?.[0].href).toBe("https://detectportal.firefox.com/success.txt");
    expect(https.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      headers: {
        Host: "detectportal.firefox.com",
        Accept: "text/plain",
        "Accept-Encoding": "identity"
      }
    });
    await expect(probe(200, "<html>login</html>")).resolves.toBe(false);
    await expect(probe(503, "success")).resolves.toBe(false);
    await expect(probe(200, "x".repeat(65))).rejects.toMatchObject({ code: "response_too_large" });
    await expect(probe(302, "success", { location: origin })).rejects.toMatchObject({
      code: "too_many_redirects"
    });
    relay(407);
    await expect(checkPublicProxy(proxy, signal)).rejects.toThrow("Proxy tunnel failed");
    expect(https).toHaveBeenCalledTimes(5);
  });

  it("pins the public IP and keeps query, host and body inside verified TLS", async () => {
    const end = vi.fn();
    https.mockImplementation((url, options, respond) => {
      options.createConnection();
      return Object.assign(new EventEmitter(), {
        end(body: string) {
          end(body);
          respond(response(200, {}, "ok"));
        }
      });
    });
    const result = await requestPublicHttp({
      proxy,
      url: origin + "/search?q=private",
      method: "POST",
      body: "private"
    });
    expect(result.body.toString()).toBe("ok");
    expect(http.mock.calls[0]?.[0]).toMatchObject({
      method: "CONNECT",
      host: proxy.address,
      port: 8080,
      path: "8.8.8.8:443",
      headers: { Host: "8.8.8.8:443" }
    });
    expect(JSON.stringify(http.mock.calls)).not.toContain("private");
    expect(tls).toHaveBeenCalledWith({
      socket,
      servername: "search.example.org",
      rejectUnauthorized: true
    });
    expect(https.mock.calls[0]?.[1]).toMatchObject({
      port: 443,
      headers: { Host: "search.example.org" }
    });
    expect(end).toHaveBeenCalledWith("private");
  });
  it("refuses blocked DNS, cleartext and rejected CONNECT without a direct retry", async () => {
    lookup.mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    await expect(requestPublicHttp({ proxy, url: origin })).rejects.toMatchObject({
      code: "ssrf_blocked"
    });
    await expect(requestPublicHttp({ proxy, url: "http://example.org" })).rejects.toThrow();
    await expect(
      requestPublicHttp({ proxy, url: origin, headers: { Authorization: "Bearer secret" } })
    ).rejects.toThrow("Credential headers");
    expect(http).not.toHaveBeenCalled();
    relay(407);
    await expect(requestPublicHttp({ proxy, url: origin })).rejects.toThrow("Proxy tunnel failed");
    expect(socket.destroy).toHaveBeenCalled();
    expect(https).not.toHaveBeenCalled();
  });
  it("streams MCP events, restricts origin and preserves retry hints", async () => {
    const fetcher = mcpProxyFetch(proxy, origin, AbortSignal.timeout(2000));
    await expect(fetcher("https://other.example.org/")).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    https.mockImplementationOnce((url, options, respond) =>
      Object.assign(new EventEmitter(), {
        end() {
          respond(response(200, { "content-type": "text/event-stream" }, "data: ok\n\n"));
        }
      })
    );
    expect(await (await fetcher(origin)).text()).toBe("data: ok\n\n");
    https.mockImplementationOnce((url, options, respond) =>
      Object.assign(new EventEmitter(), {
        end() {
          respond(response(429, { "retry-after": "90" }, ""));
        }
      })
    );
    await expect(fetcher(origin)).rejects.toMatchObject({
      failure: { code: "rate_limited", retryAfterMs: 90_000 }
    });
  });
});

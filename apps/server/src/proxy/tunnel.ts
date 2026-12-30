import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { connect } from "node:tls";
import type { ProxyEndpoint } from "./feed.js";

// Only the CONNECT authority is sent in cleartext. TLS, SNI and certificate
// verification always use the provider name, with no proxy-controlled DNS.
export async function tunnelRequest(
  proxy: ProxyEndpoint,
  target: URL,
  targetAddress: string,
  options: {
    method: string;
    headers?: Record<string, string> | undefined;
    body?: string | undefined;
    signal: AbortSignal;
  }
): Promise<IncomingMessage> {
  const { signal, method, headers, body } = options;
  signal.throwIfAborted();
  if (
    target.protocol !== "https:" ||
    target.port ||
    isIP(target.hostname.replace(/^\[|\]$/g, "")) ||
    !isIP(targetAddress)
  )
    throw new Error("A public HTTPS provider hostname is required");
  if (
    Object.keys(headers ?? {}).some((name) =>
      /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key)$/i.test(name)
    )
  )
    throw new Error("Credential headers are not allowed on anonymous routes");
  const authority = isIP(targetAddress) === 6 ? `[${targetAddress}]:443` : `${targetAddress}:443`;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const fail = () => reject(signal.aborted ? signal.reason : new Error("Proxy tunnel failed"));
    const req = httpRequest({
      host: proxy.address,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority },
      agent: false,
      signal
    });
    req.once("error", fail);
    req.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        fail();
        return;
      }
      try {
        const upstream = httpsRequest(
          target,
          {
            method,
            headers: { ...headers, Host: target.host },
            port: 443,
            signal,
            createConnection: () =>
              connect({ socket, servername: target.hostname, rejectUnauthorized: true })
          },
          resolve
        );
        upstream.once("error", fail);
        upstream.end(body);
      } catch {
        socket.destroy();
        fail();
      }
    });
    req.end();
  });
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
  const body = isJson ? ((await response.json()) as Record<string, unknown>) : {};

  if (!response.ok) {
    if (response.status === 401 && path.startsWith("/api/admin/") && !path.endsWith("/login")) {
      window.dispatchEvent(new CustomEvent("searchhub:unauthorized"));
    }
    const err = (body.error as Record<string, unknown> | undefined) ?? {};
    throw new ApiError(
      response.status,
      String(err.code ?? "request_failed"),
      String(err.message ?? `HTTP ${response.status}`)
    );
  }
  return body as T;
}

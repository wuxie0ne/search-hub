export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function cookie(name: string): string | undefined {
  const prefix = `${encodeURIComponent(name)}=`;
  return document.cookie
    .split("; ")
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  const method = (options.method ?? "GET").toUpperCase();
  if (options.body && !(options.body instanceof FormData) && !headers.has("content-type"))
    headers.set("Content-Type", "application/json");
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const csrf = cookie("sh_csrf");
    if (csrf) headers.set("X-CSRF-Token", decodeURIComponent(csrf));
  }
  const response = await fetch(path, { ...options, method, headers, credentials: "same-origin" });
  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json")
    ? ((await response.json()) as Record<string, unknown>)
    : { message: await response.text() };
  if (!response.ok) {
    const error =
      body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : {};
    if (
      response.status === 401 &&
      path.startsWith("/api/admin/") &&
      !path.endsWith("/auth/login")
    ) {
      window.dispatchEvent(new CustomEvent("searchhub:unauthorized"));
    }
    throw new ApiError(
      response.status,
      String(error.code ?? "request_failed"),
      String(error.message ?? `HTTP ${response.status}`),
      error.details
    );
  }
  return body as T;
}

export function withQuery(
  path: string,
  values: Record<string, string | number | undefined>
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    if (value !== undefined && value !== "") params.set(key, String(value));
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

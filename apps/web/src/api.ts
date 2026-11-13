import { t } from "./i18n";

const errorMessages: Record<string, string> = {
  validation_error: "请求参数校验失败",
  unauthorized: "登录已失效，请重新登录",
  forbidden: "没有执行此操作的权限",
  rate_limited: "请求过于频繁，请稍后重试",
  daily_limit: "已达到每日请求限额",
  monthly_limit: "已达到每月请求限额",
  origin_forbidden: "当前来源地址不被允许",
  csrf_failed: "安全校验失败，请刷新页面后重试",
  invalid_credentials: "账号或密码错误",
  payload_too_large: "请求内容过大",
  not_found: "请求的资源不存在",
  secret_unavailable: "该密钥的明文无法恢复",
  not_implemented: "该功能尚未实现",
  provider_unavailable: "指定渠道当前不可用",
  unsupported_filters: "没有渠道支持所选的过滤条件",
  all_providers_failed: "所有搜索渠道均调用失败",
  no_results: "没有找到搜索结果",
  circuit_open: "搜索渠道暂时熔断，请稍后重试",
  search_timeout: "搜索超时",
  request_cancelled: "请求已取消",
  invalid_or_unreachable_url: "网址无效或无法访问",
  search_failed: "搜索失败",
  request_failed: "请求失败",
  internal_error: "服务内部错误"
};

function localizedError(code: string, fallback: string): string {
  return t(errorMessages[code] ?? fallback);
}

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
    const code = String(error.code ?? "request_failed");
    const fallback = String(error.message ?? `HTTP ${response.status}`);
    throw new ApiError(response.status, code, localizedError(code, fallback), error.details);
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

import { FRESHNESS_WINDOWS_MS } from "../apps/server/src/core/ranking.js";
import type { SearchResult } from "../apps/server/src/core/types.js";

// These are candidate evidence checks, not independently verified answer labels.
type Topic = "version" | "error" | "chinese" | "freshness" | "domain";
export interface Probe {
  id: string;
  topic: Topic;
  query: string;
  domain: string;
  marker: string;
}

const targets: Record<Topic, [string, string, string][]> = {
  version: [
    ["Node.js 22 fs glob documentation", "nodejs.org", "22"],
    ["Python 3.12 pathlib walk documentation", "python.org", "3.12"],
    ["TypeScript 5.4 NoInfer release notes", "typescriptlang.org", "5.4"],
    ["PostgreSQL 16 json functions manual", "postgresql.org", "16"],
    ["Django 5.1 release notes", "djangoproject.com", "5.1"],
    ["Vue 3.5 reactive props destructure", "vuejs.org", "3.5"],
    ["React 19 useActionState", "react.dev", "19"],
    ["Vite 6 migration guide", "vite.dev", "6"],
    ["Spring Boot 3.4 configuration properties", "spring.io", "3.4"],
    ["Go 1.23 range functions release notes", "go.dev", "1.23"]
  ],
  error: [
    ["Node.js ERR_MODULE_NOT_FOUND resolution", "nodejs.org", "ERR_MODULE_NOT_FOUND"],
    ["SQLite SQLITE_BUSY_SNAPSHOT extended result code", "sqlite.org", "SQLITE_BUSY_SNAPSHOT"],
    ["PostgreSQL 23505 unique violation", "postgresql.org", "23505"],
    ["Rust E0382 moved value", "rust-lang.org", "E0382"],
    ["Python ModuleNotFoundError import", "python.org", "ModuleNotFoundError"],
    ["Redis WRONGTYPE error", "redis.io", "WRONGTYPE"],
    ["React hydration error #418", "react.dev", "418"],
    ["Docker daemon permission denied Linux", "docker.com", "permission denied"],
    ["Kubernetes ImagePullBackOff troubleshooting", "kubernetes.io", "ImagePullBackOff"],
    ["HTTP 429 Too Many Requests Retry-After", "developer.mozilla.org", "429"]
  ],
  chinese: [
    ["Vue 侦听器清理副作用", "vuejs.org", "侦听器"],
    ["React 状态快照", "react.dev", "快照"],
    ["Python 列表推导式", "python.org", "推导式"],
    ["JavaScript 闭包示例", "developer.mozilla.org", "闭包"],
    ["Kubernetes 存活探针配置", "kubernetes.io", "探针"],
    ["Git 交互式变基", "git-scm.com", "变基"],
    ["Django 模型字段参考", "djangoproject.com", "字段"],
    ["Vite 环境变量模式", "vite.dev", "环境变量"],
    ["Rust 所有权规则", "rust-lang.org", "所有权"],
    ["TypeScript 类型推断", "typescriptlang.org", "推断"]
  ],
  freshness: [
    ["latest Node.js release announcement", "nodejs.org", "node"],
    ["recent Python release news", "python.org", "python"],
    ["latest Chrome stable update", "googleblog.com", "chrome"],
    ["recent GitHub Actions changelog", "github.blog", "actions"],
    ["recent Kubernetes blog posts", "kubernetes.io", "kubernetes"],
    ["latest AWS Lambda announcement", "aws.amazon.com", "lambda"],
    ["recent Cloudflare developer blog", "cloudflare.com", "cloudflare"],
    ["latest Docker blog updates", "docker.com", "docker"],
    ["recent Java release updates", "oracle.com", "java"],
    ["latest Rust release announcement", "rust-lang.org", "rust"]
  ],
  domain: [
    ["SQLite WAL checkpoint", "sqlite.org", "checkpoint"],
    ["Node.js streams backpressure", "nodejs.org", "backpressure"],
    ["Python asyncio TaskGroup", "docs.python.org", "TaskGroup"],
    ["CSS container queries", "developer.mozilla.org", "container"],
    ["Git sparse checkout manual", "git-scm.com", "sparse"],
    ["Redis sorted sets ZADD", "redis.io", "ZADD"],
    ["PostgreSQL EXPLAIN ANALYZE", "postgresql.org", "EXPLAIN"],
    ["Docker compose profiles", "docs.docker.com", "profiles"],
    ["Go context cancellation", "go.dev", "cancel"],
    ["Kubernetes rolling deployment", "kubernetes.io", "rolling"]
  ]
};
export const probes = (Object.keys(targets) as Topic[]).flatMap((topic) =>
  targets[topic].map(([query, domain, marker], i) => ({
    id: topic + "-" + (i + 1),
    topic,
    query,
    domain,
    marker
  }))
);

export function probeOptions({ topic, domain }: Probe) {
  if (topic === "domain") return { includeDomains: [domain], strictFilters: true };
  if (topic === "freshness") return { freshness: "month", strictFilters: true };
  return topic === "chinese" ? { language: "zh" } : {};
}

export function scoreProbe(probe: Probe, results: readonly SearchResult[], now = Date.now()) {
  const onDomain = (r: SearchResult) => {
    const host = new URL(r.url).hostname;
    return host === probe.domain || host.endsWith("." + probe.domain);
  };
  const dated = (r: SearchResult) => {
    const age = now - Date.parse(r.publishedAt ?? "");
    return age >= 0 && age <= FRESHNESS_WINDOWS_MS.month;
  };
  const top = results.slice(0, 3);
  return {
    domainHit3: top.some(onDomain),
    markerHit3: top.some(
      (r) =>
        onDomain(r) &&
        (probe.topic !== "freshness" || dated(r)) &&
        [r.title, r.snippet, r.url].some((text) =>
          text.toLowerCase().includes(probe.marker.toLowerCase())
        )
    ),
    filterViolations: results.filter((r) =>
      probe.topic === "domain"
        ? !onDomain(r)
        : probe.topic === "freshness" && !!r.publishedAt && !dated(r)
    ).length,
    missingDates: probe.topic === "freshness" ? results.filter((r) => !r.publishedAt).length : 0
  };
}

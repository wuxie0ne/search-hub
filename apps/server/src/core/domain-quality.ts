const OFFICIAL_HOSTS = [
  "nodejs.org",
  "react.dev",
  "vuejs.org",
  "nextjs.org",
  "vitejs.dev",
  "vitest.dev",
  "typescriptlang.org",
  "developer.mozilla.org",
  "docs.python.org",
  "python.org",
  "go.dev",
  "pkg.go.dev",
  "rust-lang.org",
  "doc.rust-lang.org",
  "docs.rs",
  "kubernetes.io",
  "postgresql.org",
  "sqlite.org",
  "npmjs.com",
  "pypi.org",
  "tailwindcss.com",
  "hono.dev",
  "drizzle.team",
  "orm.drizzle.team",
  "modelcontextprotocol.io",
  "developers.cloudflare.com",
  "docs.github.com",
  "git-scm.com",
  "redis.io",
  "mongodb.com",
  "docker.com",
  "docs.docker.com",
  "nginx.org",
  "grafana.com",
  "prisma.io",
  "zod.dev",
  "playwright.dev",
  "eslint.org",
  "prettier.io",
  "rollupjs.org",
  "webpack.js.org",
  "babeljs.io",
  "deno.com",
  "bun.sh",
  "svelte.dev",
  "angular.dev",
  "nuxt.com",
  "astro.build",
  "tanstack.com",
  "trpc.io",
  "graphql.org",
  "expressjs.com",
  "fastify.dev",
  "arxiv.org",
  "dl.acm.org",
  "usenix.org",
  "tavily.com",
  "exa.ai",
  "openai.com",
  "anthropic.com",
  "ai-sdk.dev",
  "vercel.com"
] as const;

const LOW_QUALITY_HOSTS: ReadonlyArray<readonly [string, number]> = [
  ["pinterest.com", 0.1],
  ["facebook.com", 0.1],
  ["quora.com", 0.15],
  ["answers.yahoo.com", 0.15],
  ["linkedin.com", 0.2],
  ["x.com", 0.2],
  ["twitter.com", 0.2],
  ["youtube.com", 0.25],
  ["javatpoint.com", 0.3],
  ["tutorialspoint.com", 0.35],
  ["geeksforgeeks.org", 0.4],
  ["w3schools.com", 0.4],
  ["csdn.net", 0.4],
  ["zhihu.com", 0.45],
  ["reddit.com", 0.45],
  ["medium.com", 0.55],
  ["juejin.cn", 0.55],
  ["dev.to", 0.6]
];

const BLOG_HOSTS = ["hashnode.dev", "substack.com", "blogspot.com"] as const;

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function hostIn(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => hostMatches(host, domain));
}

/** Score host authority for developer documentation and troubleshooting sources. */
export function domainQuality(url: string): number {
  const host = hostOf(url);
  if (!host) return 0.3;
  for (const [domain, score] of LOW_QUALITY_HOSTS) {
    if (hostMatches(host, domain)) return score;
  }
  if (host === "github.com" || host === "raw.githubusercontent.com") return 0.88;
  if (host === "stackoverflow.com" || host.endsWith(".stackexchange.com")) return 0.9;
  if (hostIn(host, OFFICIAL_HOSTS)) return 1;
  if (host.startsWith("docs.") || host.startsWith("developer.")) return 0.95;
  const path = pathOf(url);
  if (/(?:^|\/)(?:docs?|documentation|reference|api|guide|manual)(?:\/|$)/i.test(path)) {
    return 0.8;
  }
  if (hostIn(host, BLOG_HOSTS)) return 0.55;
  if (host.endsWith(".dev") || host.endsWith(".io")) return 0.65;
  return 0.5;
}

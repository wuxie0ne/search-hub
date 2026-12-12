import { hostOf, pathOf } from "./domain-quality.js";
import type { SearchResult, SourceKind } from "./types.js";

interface ProjectDomains {
  readonly aliases: readonly string[];
  readonly hosts: readonly string[];
}

/**
 * High-precision project registry: a result is only "official" when the query names the
 * project *and* the result sits on that project's authoritative domain. Domain lists stay
 * deliberately narrow so unknown third-party sites fall back to "other".
 */
const PROJECTS: readonly ProjectDomains[] = [
  { aliases: ["react", "reactjs", "react js"], hosts: ["react.dev", "reactjs.org"] },
  {
    aliases: ["vue", "vuejs", "vue js"],
    hosts: ["vuejs.org", "router.vuejs.org", "pinia.vuejs.org"]
  },
  { aliases: ["nextjs", "next js"], hosts: ["nextjs.org"] },
  { aliases: ["vite", "vitejs"], hosts: ["vite.dev", "vitejs.dev"] },
  { aliases: ["vitest"], hosts: ["vitest.dev"] },
  { aliases: ["typescript"], hosts: ["typescriptlang.org"] },
  { aliases: ["node", "nodejs", "node js"], hosts: ["nodejs.org"] },
  { aliases: ["python"], hosts: ["python.org", "peps.python.org"] },
  { aliases: ["django"], hosts: ["djangoproject.com"] },
  { aliases: ["golang"], hosts: ["go.dev", "golang.org", "pkg.go.dev"] },
  {
    aliases: ["rust", "cargo"],
    hosts: ["rust-lang.org", "docs.rs", "crates.io"]
  },
  { aliases: ["kubernetes", "k8s"], hosts: ["kubernetes.io"] },
  { aliases: ["postgres", "postgresql"], hosts: ["postgresql.org"] },
  { aliases: ["sqlite"], hosts: ["sqlite.org"] },
  { aliases: ["tailwind", "tailwindcss"], hosts: ["tailwindcss.com"] },
  { aliases: ["hono"], hosts: ["hono.dev"] },
  {
    aliases: ["drizzle", "drizzle orm", "drizzle kit"],
    hosts: ["orm.drizzle.team", "drizzle.team"]
  },
  { aliases: ["prisma"], hosts: ["prisma.io"] },
  { aliases: ["zod"], hosts: ["zod.dev"] },
  { aliases: ["playwright"], hosts: ["playwright.dev"] },
  { aliases: ["svelte", "sveltekit"], hosts: ["svelte.dev"] },
  { aliases: ["angular"], hosts: ["angular.dev", "angular.io"] },
  { aliases: ["nuxt"], hosts: ["nuxt.com"] },
  { aliases: ["astro"], hosts: ["astro.build"] },
  { aliases: ["tanstack", "react query"], hosts: ["tanstack.com"] },
  { aliases: ["trpc"], hosts: ["trpc.io"] },
  { aliases: ["graphql"], hosts: ["graphql.org"] },
  { aliases: ["expressjs", "express js"], hosts: ["expressjs.com"] },
  { aliases: ["fastify"], hosts: ["fastify.dev"] },
  { aliases: ["docker"], hosts: ["docker.com", "docs.docker.com"] },
  { aliases: ["redis"], hosts: ["redis.io"] },
  { aliases: ["mongodb", "mongo"], hosts: ["mongodb.com"] },
  { aliases: ["nginx"], hosts: ["nginx.org", "nginx.com"] },
  { aliases: ["deno"], hosts: ["deno.com", "deno.land"] },
  { aliases: ["bun"], hosts: ["bun.sh"] },
  { aliases: ["eslint"], hosts: ["eslint.org"] },
  { aliases: ["webpack"], hosts: ["webpack.js.org"] },
  { aliases: ["rollup"], hosts: ["rollupjs.org"] },
  { aliases: ["babel"], hosts: ["babeljs.io"] },
  { aliases: ["mcp", "model context protocol"], hosts: ["modelcontextprotocol.io"] },
  { aliases: ["cloudflare"], hosts: ["developers.cloudflare.com", "cloudflare.com"] },
  { aliases: ["openai"], hosts: ["openai.com", "platform.openai.com"] },
  { aliases: ["anthropic", "claude"], hosts: ["anthropic.com", "docs.anthropic.com"] },
  { aliases: ["vercel", "ai sdk"], hosts: ["vercel.com", "ai-sdk.dev", "sdk.vercel.ai"] },
  { aliases: ["npm"], hosts: ["npmjs.com"] },
  { aliases: ["pnpm"], hosts: ["pnpm.io"] },
  { aliases: ["yarn"], hosts: ["yarnpkg.com"] },
  { aliases: ["git"], hosts: ["git-scm.com"] },
  { aliases: ["mdn", "javascript", "web api"], hosts: ["developer.mozilla.org"] },
  { aliases: ["swagger", "openapi"], hosts: ["swagger.io", "openapis.org"] }
];

const CODE_HOSTS = [
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "gitee.com",
  "sourceforge.net",
  "git.sr.ht",
  "launchpad.net",
  "raw.githubusercontent.com",
  "gist.github.com",
  "codeload.github.com"
] as const;

const DISCUSSION_HOSTS = [
  "stackoverflow.com",
  "superuser.com",
  "serverfault.com",
  "askubuntu.com",
  "mathoverflow.net",
  "stackexchange.com",
  "reddit.com",
  "news.ycombinator.com",
  "discourse.group",
  "discourse.org"
] as const;

const DISCUSSION_HOST_PREFIXES = ["community.", "forum.", "forums.", "discuss.", "discussion."];

/** Content farms, link aggregators, scraped mirrors, and low-signal social platforms. */
const AGGREGATOR_HOSTS = [
  "pinterest.com",
  "quora.com",
  "answers.yahoo.com",
  "facebook.com",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "medium.com",
  "dev.to",
  "hashnode.dev",
  "hashnode.com",
  "blogspot.com",
  "substack.com",
  "wordpress.com",
  "tumblr.com",
  "w3schools.com",
  "geeksforgeeks.org",
  "tutorialspoint.com",
  "javatpoint.com",
  "programiz.com",
  "csdn.net",
  "zhihu.com",
  "juejin.cn",
  "cnblogs.com",
  "segmentfault.com",
  "51cto.com",
  "youtube.com",
  "bilibili.com",
  "slideshare.net",
  "scribd.com",
  "studocu.com",
  "coursehero.com",
  "gitcode.com",
  "gitclone.com",
  "gitee.io"
] as const;

const AGGREGATOR_PATH_RE = /\/(?:mirror|mirrors|repost|reposted|scraped|copy-of)(?:\/|$)/i;
const DISCUSSION_PATH_RE =
  /^\/(?:[^/]+\/[^/]+\/(?:issues|discussions|pulls)(?:\/|$)|[^/]+\/[^/]+\/-\/(?:issues|merge_requests)(?:\/|$))/i;

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function normalizeText(value: string): string {
  return ` ${value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
}

function isOfficialForQuery(host: string, normalizedQuery: string): boolean {
  for (const project of PROJECTS) {
    if (!project.hosts.some((domain) => hostMatches(host, domain))) continue;
    if (project.aliases.some((alias) => normalizedQuery.includes(normalizeText(alias)))) {
      return true;
    }
  }
  return false;
}

function isDiscussionHost(host: string): boolean {
  if (DISCUSSION_HOSTS.some((domain) => hostMatches(host, domain))) return true;
  return DISCUSSION_HOST_PREFIXES.some((prefix) => host.startsWith(prefix));
}

function isAggregator(host: string, path: string): boolean {
  if (AGGREGATOR_HOSTS.some((domain) => hostMatches(host, domain))) return true;
  return AGGREGATOR_PATH_RE.test(path);
}

/**
 * Classify a single search result as official project documentation, source repository,
 * community discussion, syndicated/mirror aggregate, or unknown ("other").
 *
 * Conservative by design: official status requires both a project mention in the query and
 * an authoritative host, so unrelated highly-ranked domains never inflate relevance.
 */
export function classifySource(query: string, result: SearchResult): SourceKind {
  if (result.sourceKind) return result.sourceKind;
  const url = result.normalizedUrl || result.url;
  const host = hostOf(url) || hostOf(result.url);
  if (!host) return "other";
  const path = pathOf(url) || pathOf(result.url);

  if (isDiscussionHost(host)) return "community";
  if (isOfficialForQuery(host, normalizeText(query))) return "official";
  if (isAggregator(host, path)) return "aggregator";
  if (CODE_HOSTS.some((domain) => hostMatches(host, domain))) {
    return DISCUSSION_PATH_RE.test(path) ? "community" : "repository";
  }
  return "other";
}

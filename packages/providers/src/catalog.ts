import {
  ProviderMetadataSchema,
  type ProviderCapability,
  type ProviderMetadata
} from "@searchhub/provider-contract";

const allFilters = {
  language: true,
  region: true,
  freshness: true,
  includeDomains: true,
  excludeDomains: true,
  pagination: false
} as const;
const noFilters = {
  language: false,
  region: false,
  freshness: false,
  includeDomains: false,
  excludeDomains: false,
  pagination: false
} as const;

interface CatalogSeed {
  id: string;
  name: string;
  credentialMode: ProviderMetadata["credentialMode"];
  capabilities: ProviderCapability[];
  protocol: ProviderMetadata["protocol"];
  status: ProviderMetadata["implementationStatus"];
  website: string;
  documentationUrl?: string;
  supportedFilters?: ProviderMetadata["supportedFilters"];
  maxResults?: number;
}

const seeds: CatalogSeed[] = [
  {
    id: "anysearch",
    name: "AnySearch",
    credentialMode: "optional",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "live_verified",
    website: "https://anysearch.com",
    supportedFilters: { ...noFilters, language: true, region: true }
  },
  {
    id: "bocha",
    name: "Bocha",
    credentialMode: "required",
    capabilities: ["web_search", "news_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://open.bochaai.com",
    documentationUrl: "https://api.bochaai.com/v1/web-search",
    maxResults: 50
  },
  {
    id: "jina",
    name: "Jina",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://jina.ai",
    documentationUrl: "https://jina.ai/reader",
    maxResults: 20
  },
  {
    id: "kagi",
    name: "Kagi",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://kagi.com"
  },
  {
    id: "keenable",
    name: "Keenable",
    credentialMode: "optional",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "live_verified",
    website: "https://keenable.ai"
  },
  {
    id: "linkup",
    name: "Linkup",
    credentialMode: "required",
    capabilities: ["web_search", "research"],
    protocol: "rest",
    status: "simulated",
    website: "https://linkup.so"
  },
  {
    id: "metaso",
    name: "Metaso",
    credentialMode: "required",
    capabilities: ["web_search", "academic_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://metaso.cn",
    maxResults: 50
  },
  {
    id: "moonshot",
    name: "Moonshot",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://platform.moonshot.ai"
  },
  {
    id: "moonshot-cn",
    name: "Moonshot CN",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://platform.moonshot.cn"
  },
  {
    id: "ollama",
    name: "Ollama Cloud",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://ollama.com"
  },
  {
    id: "parallel",
    name: "Parallel",
    credentialMode: "optional",
    capabilities: ["web_search", "research"],
    protocol: "mixed",
    status: "live_verified",
    website: "https://parallel.ai",
    maxResults: 20,
    supportedFilters: { ...noFilters, pagination: false }
  },
  {
    id: "perplexity",
    name: "Perplexity",
    credentialMode: "required",
    capabilities: ["web_search", "news_search", "research"],
    protocol: "rest",
    status: "simulated",
    website: "https://perplexity.ai"
  },
  {
    id: "querit",
    name: "Querit",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://querit.ai"
  },
  {
    id: "serpapi",
    name: "SerpApi",
    credentialMode: "required",
    capabilities: [
      "web_search",
      "news_search",
      "academic_search",
      "shopping_search",
      "maps_search"
    ],
    protocol: "rest",
    status: "simulated",
    website: "https://serpapi.com"
  },
  {
    id: "serper",
    name: "Serper",
    credentialMode: "required",
    capabilities: ["web_search", "news_search", "shopping_search", "maps_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://serper.dev",
    maxResults: 10,
    supportedFilters: allFilters
  },
  {
    id: "stepfun",
    name: "StepFun",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://platform.stepfun.com"
  },
  {
    id: "tinyfish",
    name: "TinyFish",
    credentialMode: "optional",
    capabilities: ["web_search", "extract"],
    protocol: "mixed",
    status: "simulated",
    website: "https://tinyfish.ai"
  },
  {
    id: "zai",
    name: "Z.ai Standard",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://z.ai"
  },
  {
    id: "zai-coding",
    name: "Z.ai Coding Plan",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "mcp",
    status: "simulated",
    website: "https://z.ai"
  },
  {
    id: "zhipu",
    name: "Zhipu Standard",
    credentialMode: "required",
    capabilities: ["web_search", "news_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://bigmodel.cn",
    maxResults: 50
  },
  {
    id: "zhipu-coding",
    name: "Zhipu Coding Plan",
    credentialMode: "required",
    capabilities: ["web_search"],
    protocol: "mcp",
    status: "simulated",
    website: "https://bigmodel.cn"
  },
  {
    id: "tavily",
    name: "Tavily",
    credentialMode: "optional",
    capabilities: ["web_search", "news_search", "extract", "research"],
    protocol: "rest",
    status: "live_verified",
    website: "https://tavily.com",
    maxResults: 20,
    supportedFilters: { ...allFilters, language: false, pagination: false }
  },
  {
    id: "exa",
    name: "Exa",
    credentialMode: "optional",
    capabilities: ["web_search", "academic_search", "extract"],
    protocol: "mixed",
    status: "live_verified",
    website: "https://exa.ai",
    maxResults: 25,
    supportedFilters: { ...noFilters, freshness: true, includeDomains: true, excludeDomains: true }
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    credentialMode: "required",
    capabilities: ["web_search", "extract", "crawl", "research"],
    protocol: "rest",
    status: "simulated",
    website: "https://firecrawl.dev"
  },
  {
    id: "you",
    name: "You.com",
    credentialMode: "required",
    capabilities: ["web_search", "news_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://you.com"
  },
  {
    id: "brave",
    name: "Brave",
    credentialMode: "required",
    capabilities: ["web_search", "news_search", "image_search"],
    protocol: "rest",
    status: "simulated",
    website: "https://brave.com/search/api"
  }
];

export const PROVIDER_CATALOG: readonly ProviderMetadata[] = seeds.map((seed) =>
  ProviderMetadataSchema.parse({
    id: seed.id,
    name: seed.name,
    description: `${seed.name} search provider`,
    credentialMode: seed.credentialMode,
    capabilities: seed.capabilities,
    supportedFilters: seed.supportedFilters ?? noFilters,
    maxResults: seed.maxResults ?? 10,
    protocol: seed.protocol,
    implementationStatus: seed.status,
    website: seed.website,
    ...(seed.documentationUrl ? { documentationUrl: seed.documentationUrl } : {}),
    signupUrl: seed.website
  })
);

const catalogIds = new Set<string>();
for (const provider of PROVIDER_CATALOG) {
  if (catalogIds.has(provider.id)) throw new Error(`Duplicate provider catalog ID: ${provider.id}`);
  catalogIds.add(provider.id);
}
if (PROVIDER_CATALOG.length !== 26) {
  throw new Error(`Provider catalog must contain 26 entries; received ${PROVIDER_CATALOG.length}`);
}

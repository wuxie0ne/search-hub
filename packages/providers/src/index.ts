import { BochaAdapter } from "./adapters/bocha.js";
import { ExaAdapter } from "./adapters/exa.js";
import { JinaAdapter } from "./adapters/jina.js";
import { MetasoAdapter } from "./adapters/metaso.js";
import { ParallelAdapter } from "./adapters/parallel.js";
import { createExtendedRestAdapters } from "./adapters/rest-products.js";
import { SerperAdapter } from "./adapters/serper.js";
import { TavilyAdapter } from "./adapters/tavily.js";
import { ZhipuAdapter } from "./adapters/zhipu.js";
import { ProviderRegistry } from "./registry.js";
import type { RemoteMcpCaller } from "./remote-mcp.js";

export { PROVIDER_CATALOG } from "./catalog.js";
export { ProviderRegistry } from "./registry.js";
export { validateProviderEndpoint, classifyHttpFailure, parseRetryAfter } from "./http-client.js";
export {
  BochaAdapter,
  ExaAdapter,
  JinaAdapter,
  MetasoAdapter,
  ParallelAdapter,
  SerperAdapter,
  TavilyAdapter,
  ZhipuAdapter
};

export interface AdapterFactoryOptions {
  readonly fetcher?: typeof fetch;
  readonly remoteMcpCaller?: RemoteMcpCaller;
}

export function createProviderRegistry(options: AdapterFactoryOptions = {}): ProviderRegistry {
  const registry = new ProviderRegistry();
  const adapters = [
    new BochaAdapter(options.fetcher),
    new JinaAdapter(options.fetcher),
    new SerperAdapter(options.fetcher),
    new TavilyAdapter(options.fetcher),
    new ExaAdapter(options.fetcher, options.remoteMcpCaller),
    new ParallelAdapter(options.fetcher, options.remoteMcpCaller),
    new MetasoAdapter(options.fetcher),
    new ZhipuAdapter(options.fetcher),
    ...createExtendedRestAdapters(options.fetcher, options.remoteMcpCaller)
  ];
  for (const adapter of adapters) registry.register(adapter);
  return registry;
}

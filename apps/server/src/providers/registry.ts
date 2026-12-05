import type { ProviderMetadata } from "../core/types.js";
import type { ProviderAdapter } from "./base.js";
import { AnySearchAdapter } from "./adapters/anysearch.js";
import { BochaAdapter } from "./adapters/bocha.js";
import { BraveAdapter } from "./adapters/brave.js";
import { DuckDuckGoAdapter } from "./adapters/duckduckgo.js";
import { ExaAdapter } from "./adapters/exa.js";
import { KeenableAdapter } from "./adapters/keenable.js";
import { LinkupAdapter } from "./adapters/linkup.js";
import { MetasoAdapter } from "./adapters/metaso.js";
import { ParallelAdapter } from "./adapters/parallel.js";
import { SearxngAdapter } from "./adapters/searxng.js";
import { SerperAdapter } from "./adapters/serper.js";
import { TavilyAdapter } from "./adapters/tavily.js";
import { ZhipuAdapter } from "./adapters/zhipu.js";

export function createDefaultAdapters(): readonly ProviderAdapter[] {
  return [
    new KeenableAdapter(),
    new ParallelAdapter(),
    new ExaAdapter(),
    new TavilyAdapter(),
    new LinkupAdapter(),
    new SerperAdapter(),
    new BraveAdapter(),
    new BochaAdapter(),
    new ZhipuAdapter(),
    new MetasoAdapter(),
    new SearxngAdapter(),
    new AnySearchAdapter(),
    new DuckDuckGoAdapter()
  ];
}

export class ProviderRegistry {
  readonly #adapters: ReadonlyMap<string, ProviderAdapter>;

  constructor(adapters: readonly ProviderAdapter[] = createDefaultAdapters()) {
    this.#adapters = new Map(adapters.map((a) => [a.metadata.id, a]));
  }

  get(id: string): ProviderAdapter | undefined {
    return this.#adapters.get(id);
  }

  list(): readonly ProviderAdapter[] {
    return [...this.#adapters.values()];
  }

  catalog(): readonly ProviderMetadata[] {
    return this.list().map((a) => a.metadata);
  }
}

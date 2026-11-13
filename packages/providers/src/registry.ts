import type { ProviderAdapter, ProviderMetadata } from "@searchhub/provider-contract";

import { PROVIDER_CATALOG } from "./catalog.js";

export class ProviderRegistry {
  readonly #metadata = new Map<string, ProviderMetadata>();
  readonly #adapters = new Map<string, ProviderAdapter>();

  constructor(catalog: readonly ProviderMetadata[] = PROVIDER_CATALOG) {
    for (const metadata of catalog) this.#metadata.set(metadata.id, metadata);
  }

  register(adapter: ProviderAdapter): this {
    const catalogEntry = this.#metadata.get(adapter.metadata.id);
    if (!catalogEntry)
      throw new Error(`Provider ${adapter.metadata.id} is absent from the catalog`);
    if (this.#adapters.has(adapter.metadata.id)) {
      throw new Error(`Provider adapter ${adapter.metadata.id} is already registered`);
    }
    this.#metadata.set(adapter.metadata.id, adapter.metadata);
    this.#adapters.set(adapter.metadata.id, adapter);
    return this;
  }

  getMetadata(id: string): ProviderMetadata | undefined {
    return this.#metadata.get(id);
  }

  getAdapter(id: string): ProviderAdapter | undefined {
    return this.#adapters.get(id);
  }

  requireAdapter(id: string): ProviderAdapter {
    const adapter = this.getAdapter(id);
    if (!adapter) throw new Error(`Provider ${id} is not implemented`);
    return adapter;
  }

  listMetadata(): readonly ProviderMetadata[] {
    return [...this.#metadata.values()];
  }

  listAdapters(): readonly ProviderAdapter[] {
    return [...this.#adapters.values()];
  }
}

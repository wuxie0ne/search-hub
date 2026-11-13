import {
  ProviderError,
  type ProviderAdapter,
  type ProviderConfig,
  type ProviderContext,
  type ProviderExtractInput,
  type ProviderExtractResponse,
  type ProviderMetadata,
  type ProviderSearchInput,
  type ProviderSearchResponse,
  type ValidationResult
} from "@searchhub/provider-contract";
import { resolvePublicAddresses } from "@searchhub/shared";

import { validateProviderEndpoint, type Fetcher } from "./http-client.js";

export abstract class BaseProviderAdapter implements ProviderAdapter {
  abstract readonly metadata: ProviderMetadata;
  protected readonly defaultEndpoint: string;
  protected readonly fetcher: Fetcher | undefined;

  protected constructor(defaultEndpoint: string, fetcher?: Fetcher) {
    this.defaultEndpoint = defaultEndpoint;
    this.fetcher = fetcher;
  }

  async validateConfig(config: ProviderConfig): Promise<ValidationResult> {
    const errors: string[] = [];
    if (config.baseUrl) {
      try {
        const endpoint = validateProviderEndpoint(config.baseUrl);
        await resolvePublicAddresses(endpoint.hostname);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : "Invalid endpoint");
      }
    }
    return { valid: errors.length === 0, errors };
  }

  abstract search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse>;

  async extract?(
    input: ProviderExtractInput,
    context: ProviderContext
  ): Promise<ProviderExtractResponse>;

  protected endpoint(configOverride?: string): string {
    const endpoint = configOverride ?? this.defaultEndpoint;
    validateProviderEndpoint(endpoint);
    return endpoint;
  }

  protected assertSupportedFilters(input: ProviderSearchInput): void {
    const unsupported: string[] = [];
    if (input.language && !this.metadata.supportedFilters.language) unsupported.push("language");
    if (input.region && !this.metadata.supportedFilters.region) unsupported.push("region");
    if (input.freshness && !this.metadata.supportedFilters.freshness) unsupported.push("freshness");
    if (input.includeDomains.length > 0 && !this.metadata.supportedFilters.includeDomains)
      unsupported.push("includeDomains");
    if (input.excludeDomains.length > 0 && !this.metadata.supportedFilters.excludeDomains)
      unsupported.push("excludeDomains");
    if (input.page && !this.metadata.supportedFilters.pagination) unsupported.push("pagination");
    if (unsupported.length > 0) {
      throw new ProviderError({
        code: "unsupported_filter",
        message: `${this.metadata.name} does not support: ${unsupported.join(", ")}`,
        retryable: false,
        affectsCredential: false
      });
    }
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function businessError(provider: string, payload: Record<string, unknown>): never {
  const code = payload.code ?? payload.status;
  const message = payload.message ?? payload.msg ?? payload.readableMessage;
  throw new ProviderError({
    code: "invalid_response",
    message: `${provider} rejected the request${code === undefined ? "" : ` (code ${String(code).slice(0, 40)})`}${typeof message === "string" ? `: ${message.slice(0, 300)}` : ""}`,
    retryable: false,
    affectsCredential: false
  });
}
